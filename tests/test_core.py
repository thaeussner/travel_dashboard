"""Tests for parsing, the emission model and the trip structure. Run: python -m unittest discover -s tests"""

import datetime as dt
import tempfile
import textwrap
import unittest
from pathlib import Path

from travel_dashboard import factors, geo, montecarlo, places as places_mod, trip as trip_mod
from travel_dashboard.model import kg
from travel_dashboard.profiles import Profiles, Sampler, links, plain
from travel_dashboard.tables import Issue, Travel, Waypoint, read_costs, read_travel, read_waypoints

ROOT = Path(__file__).resolve().parent.parent
PROFILES = Profiles.load(ROOT / "config" / "emissions.toml")
AIRPORTS = geo.load_airports(ROOT / "data" / "reference" / "airports.csv")
CENTRAL = Sampler(None)
DETOUR = PROFILES.cfg["distance"]


def write(tmp: str, name: str, text: str) -> Path:
    p = Path(tmp) / name
    p.write_text(textwrap.dedent(text).lstrip(), encoding="utf-8")
    return p


def leg(id, frm, to, mode, km, date="2026-10-01", **kw) -> Travel:
    return Travel(id=id, type="leg", from_=frm, to=to, mode=mode, km=km, date=dt.date.fromisoformat(date), **kw)


def alt(id, option, frm, to, mode="plane", km=1000, main=False, **kw) -> Travel:
    return Travel(id=id, type="alt", from_=frm, to=to, mode=mode, km=km, option=option, main=main, **kw)


def wp(id, type, arrive=None, depart=None) -> Waypoint:
    d = lambda s: dt.date.fromisoformat(s) if s else None  # noqa: E731
    return Waypoint(id, id.title(), type, "", d(arrive), d(depart))


class TestTables(unittest.TestCase):
    def test_costs_fix_ups_and_skips(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = write(tmp, "costs.csv", """
                id,date,amount,category,country
                a,2026-10-01,"4,50",coffe,Spain
                b,2026-10-02,12,snacks,
                c,not-a-date,3,coffee,Spain
            """)
            issues: list[Issue] = []
            rows = read_costs(p, issues)
        self.assertEqual([r.id for r in rows], ["a", "b"])
        self.assertEqual((rows[0].amount, rows[0].category), (4.5, "coffee"))
        self.assertEqual((rows[1].category, rows[1].country), ("other", "Unknown"))
        self.assertEqual([i.id for i in issues if i.level == "error"], ["c"])

    def test_waypoint_and_travel_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            w = write(tmp, "waypoints.csv", """
                id,name,type,country,arrive,depart,note
                ,Hendaye,overnight,France,2026-09-26,2026-09-27,
            """)
            t = write(tmp, "travel.csv", """
                id,type,option,main,date,from,to,mode,vehicle,km,occ_max,occ_obs,fuel_l,note
                L1,leg,,,2026-09-26,a,b,Fast Ferry,,126,859,900,,
                L2,leg,,,,a,b,train,,100,,,,
                A1,alt,,yes,,a,b,flight,,500,,,,
            """)
            issues: list[Issue] = []
            wps, travel = read_waypoints(w, issues), read_travel(t, issues)
        self.assertEqual((wps[0].id, wps[0].type), ("hendaye", "stop"))
        self.assertEqual([x.id for x in travel], ["L1", "A1"])
        self.assertEqual(travel[0].mode, "fast_ferry")
        self.assertEqual((travel[1].mode, travel[1].option, travel[1].main), ("plane", "A1", True))
        self.assertTrue(any("above the maximum" in i.message for i in issues))


class TestModel(unittest.TestCase):
    def test_factor_mode_uses_published_factor_at_typical_load(self):
        t = leg("L", "a", "b", "train", 610, vehicle="TGV Lyria", occ_max=507)
        p = PROFILES.resolve(t)
        self.assertEqual(p.label, "TGV Lyria")
        self.assertAlmostEqual(kg(t, p, CENTRAL, occ="typical"), 610 * 2.5 / 1000)

    def test_observed_occupancy_rescales(self):
        t = leg("L", "a", "b", "coach", 100, occ_max=50, occ_obs=10)
        p = PROFILES.resolve(t)
        typical = kg(t, p, CENTRAL, occ="typical")
        observed = kg(t, p, CENTRAL, occ="observed")
        self.assertAlmostEqual(observed / typical, 50 * 0.5 / 10)

    def test_ferry_allocation_order(self):
        t = leg("L", "a", "b", "fast_ferry", 126, vehicle="Bencomo Express", occ_max=859, occ_obs=150)
        p = PROFILES.resolve(t)
        vals = {a: kg(t, p, CENTRAL, alloc=a, occ="observed") for a in ("passenger", "iso", "mass")}
        self.assertGreater(vals["passenger"], vals["iso"])
        self.assertGreater(vals["iso"], vals["mass"])
        # ISO: 38.3 t over 150 passengers + ~160 passenger-equivalents of vehicles
        self.assertAlmostEqual(vals["iso"], 123, delta=3)

    def test_flight_classes_and_non_co2(self):
        tp = alt("A", "o", "a", "b", km=139, vehicle="ATR 72-600")
        wide = alt("B", "o", "a", "b", km=6852, vehicle="A350")
        guess = alt("C", "o", "a", "b", km=6852)
        self.assertEqual(PROFILES.resolve(tp).flight_class, "turboprop")
        self.assertEqual(PROFILES.resolve(wide).flight_class, "wide")
        self.assertEqual(PROFILES.resolve(guess).flight_class, "wide")
        p = PROFILES.resolve(wide)
        self.assertGreater(kg(wide, p, CENTRAL, nonco2="full"), kg(wide, p, CENTRAL, nonco2="co2"))

    def test_sail_engine_hours(self):
        t = leg("S", "a", "b", "sail", 5300, occ_obs=5, engine_h=40)
        p = PROFILES.resolve(t)
        self.assertEqual(p.grade, "B")
        self.assertAlmostEqual(kg(t, p, CENTRAL, occ="observed"), 40 * 2.5 * 3.33 / 5)

    def test_ship_breakdown_matches_model(self):
        from travel_dashboard.model import ship_breakdown
        t = leg("F", "a", "b", "ferry", 1300, vehicle="Marie Curie", occ_max=880, occ_obs=200)
        p = PROFILES.resolve(t)
        b = ship_breakdown(t, p, "observed")
        for alloc in ("passenger", "iso", "mass"):
            self.assertAlmostEqual(b["methods"][alloc]["kg"], kg(t, p, CENTRAL, alloc=alloc, occ="observed"), delta=0.1)
        self.assertAlmostEqual(sum(b["methods"]["iso"]["shares"]), 1, places=3)

    def test_word_matching(self):
        # 'ter' (French regional trains) must not match 'Tenerife'
        self.assertIsNone(PROFILES.match_vehicle("train", "Tren de Tenerife"))
        self.assertEqual(PROFILES.match_vehicle("train", "TER Nouvelle-Aquitaine")["name"], "TER")
        self.assertEqual(PROFILES.match_vehicle("fast_ferry", "Fred. Olsen · Bencomo Express")["name"], "Bencomo Express")
        self.assertEqual(PROFILES.match_vehicle("fast_ferry", "FRS Express des Îles")["name"], "FRS Express des Îles")
        self.assertEqual(PROFILES.match_vehicle("fast_ferry", "Corail Express")["name"], "FRS Express des Îles")
        self.assertEqual(PROFILES.match_vehicle("car", "hitchhiking, Toyota Hilux")["name"], "Hitchhiking")
        self.assertIsNone(PROFILES.match_vehicle("car", "rental car"))

    def test_passenger_catamaran_has_no_freight(self):
        t = leg("F", "a", "b", "fast_ferry", 80, vehicle="FRS Express des Îles")
        p = PROFILES.resolve(t)
        # 80 km = 43.2 nm × 33 kg/nm × 3.88 kg CO2e/kg, over 420 seats × 40 %; no vehicles to share it
        expected = 80 / 1.852 * 33 * 3.88 / (420 * 0.40)
        for alloc in ("passenger", "iso", "mass"):
            self.assertAlmostEqual(kg(t, p, CENTRAL, alloc=alloc), expected, places=3)

    def test_hitchhiking_is_a_share_of_the_car(self):
        t = leg("H", "a", "b", "car", 1000, vehicle="hitchhiking")
        p = PROFILES.resolve(t)
        self.assertEqual((p.label, p.grade), ("Hitchhiking", "D"))
        self.assertAlmostEqual(kg(t, p, CENTRAL), 1000 * 0.215 / 2.5)
        t.occ_obs = 4
        self.assertAlmostEqual(kg(t, p, CENTRAL, occ="observed"), 1000 * 0.215 / 4)

    def test_sail_uses_logged_fuel(self):
        t = leg("L", "a", "b", "sail", 5300, occ_obs=5, fuel_l=150)
        p = PROFILES.resolve(t)
        self.assertEqual(p.grade, "A")
        self.assertAlmostEqual(kg(t, p, CENTRAL, occ="observed"), 150 * 3.33 / 5)   # marine diesel, no biofuel


class TestTrip(unittest.TestCase):
    def setUp(self):
        self.wps = [
            wp("home", "destination", None, "2026-09-26"),
            wp("s1", "stop", "2026-09-26", "2026-09-26"),
            wp("s2", "stop", "2026-09-26", "2026-09-26"),
            wp("d1", "destination", "2026-09-28", "2026-10-10"),
            wp("d2", "destination", "2026-10-10", None),
        ]
        self.legs = [
            leg("L1", "home", "s1", "train", 300, "2026-09-26"),
            leg("L2", "s1", "s2", "train", 200, "2026-09-26"),
            leg("L3", "s2", "d1", "ferry", 900, "2026-09-27"),
            leg("L4", "d1", "d2", "fast_ferry", 120, "2026-10-10"),
        ]

    def test_ordering_breaks_date_ties_with_legs(self):
        shuffled = [self.wps[2], self.wps[0], self.wps[4], self.wps[1], self.wps[3]]
        t = trip_mod.build(shuffled, self.legs, [])
        self.assertEqual([w.id for w in t.waypoints], ["home", "s1", "s2", "d1", "d2"])

    def test_destination_level_uses_main_option(self):
        alts = [alt("A1", "direct", "home", "d1"), alt("A2", "via", "home", "Hub"), alt("A3", "via", "Hub", "d1", main=True)]
        t = trip_mod.build(self.wps, self.legs + alts, [])
        j = t.journeys["destination"][0]
        self.assertEqual((j.option.id, [o.id for o in j.extras]), ("via", ["direct"]))
        self.assertEqual([x.id for x in j.legs], ["L1", "L2", "L3"])
        self.assertEqual(j.date, dt.date(2026, 9, 27))

    def test_stop_level_swaps_single_hops(self):
        alts = [alt("A1", "direct", "home", "d1"),
                alt("S1", "first", "home", "s1", main=True), alt("S2", "rest", "s1", "d1", main=True)]
        t = trip_mod.build(self.wps, self.legs + alts, [])
        self.assertEqual([j.option.id for j in t.journeys["stop"][:2]], ["first", "rest"])
        # one hop only: it replaces its leg, the rest of the journey is the same in both worlds
        t2 = trip_mod.build(self.wps, self.legs + alts[:2], [])
        self.assertEqual([(j.start, j.end, j.option.id if j.option else None) for j in t2.journeys["stop"]],
                         [("home", "s1", "first"), ("s1", "d1", None), ("d1", "d2", None)])
        self.assertEqual(t2.journeys["destination"][0].option.id, "direct")    # Destinations keep the journey

    def test_local_travel_stays_out_of_journeys(self):
        local = leg("C1", "d1", "d1", "car", 300, "2026-10-03", occ_obs=2)
        alts = [alt("A1", "direct", "home", "d1"), alt("A2", "hop", "d1", "d2")]
        issues: list[Issue] = []
        t = trip_mod.build(self.wps, self.legs + [local] + alts, issues)
        self.assertEqual([w.id for w in t.waypoints], ["home", "s1", "s2", "d1", "d2"])
        self.assertIn("C1", [x.id for x in t.legs])
        for level in t.journeys.values():
            for j in level:
                self.assertNotIn("C1", [x.id for x in j.legs])
        self.assertFalse(any(i.id == "C1" for i in issues))

    def test_broken_options_are_reported(self):
        issues: list[Issue] = []
        alts = [alt("A1", "gap", "home", "X"), alt("A2", "gap", "Y", "d1"),
                alt("A3", "skip", "home", "d2")]
        t = trip_mod.build(self.wps, self.legs + alts, issues)
        self.assertEqual([o.id for o in t.options], ["skip"])
        self.assertIsNone(t.journeys["destination"][0].option)
        msgs = " ".join(i.message for i in issues)
        self.assertIn("one chain", msgs)
        self.assertNotIn("skip", [i.id for i in issues])           # skipping a destination makes it a direct one

    def test_direct_level_replaces_several_destinations(self):
        local = leg("C1", "d1", "d1", "car", 300, "2026-10-03")      # at a place the direct flight skips
        alts = [alt("A1", "first", "home", "d1", main=True), alt("D1", "direct", "home", "d2")]
        t = trip_mod.build(self.wps, self.legs + [local] + alts, [])
        self.assertEqual(t.options[1].level, "direct")
        self.assertEqual([j.option.id if j.option else None for j in t.journeys["destination"]], ["first", None])
        (j,) = t.journeys["direct"]                                  # one journey home → d2 instead of two
        self.assertEqual((j.start, j.end, j.option.id), ("home", "d2", "direct"))
        self.assertEqual(sorted(x.id for x in j.legs), ["C1", "L1", "L2", "L3", "L4"])   # local travel included
        self.assertEqual(j.skipped, ["s1", "s2", "d1"])
        for lvl in ("destination", "stop"):                          # elsewhere d1 is visited in both worlds
            self.assertNotIn("C1", [x.id for jj in t.journeys[lvl] for x in jj.legs])
        mc = montecarlo.run(t, PROFILES, dt.date(2026, 12, 1), 50, 1)
        self.assertGreater(mc["local_total"]["destination|iso|typical|full|all"][1], 0)
        self.assertEqual(mc["local_total"]["direct|iso|typical|full|all"][1], 0)   # only in your travel there

    def test_direct_alternative_may_start_at_a_stop(self):
        alts = [alt("D1", "from-s1", "s1", "d2", main=True)]           # e.g. fly from Paris, TGV before it
        issues: list[Issue] = []
        t = trip_mod.build(self.wps, self.legs + alts, issues)
        self.assertEqual(issues, [])
        self.assertEqual([(j.start, j.end, j.option.id if j.option else None) for j in t.journeys["direct"]],
                         [("home", "s1", None), ("s1", "d2", "from-s1")])
        self.assertEqual([x.id for x in t.journeys["direct"][0].legs], ["L1"])    # the same in both worlds

    def test_shared_airports_prefer_destinations(self):
        wps = [Waypoint("lp", "La Palma", "destination", arrive=dt.date(2026, 10, 8), airport="SPC"),
               Waypoint("lc", "Los Cristianos", "stop", arrive=dt.date(2026, 10, 17), airport="TFS TFN"),
               Waypoint("em", "El Medano", "destination", arrive=dt.date(2026, 10, 17), airport="TFS TFN")]
        legs = [leg("F", "lp", "lc", "fast_ferry", 140, "2026-10-17"), leg("B", "lc", "em", "bus", 20, "2026-10-17")]
        issues: list[Issue] = []
        t = trip_mod.build(wps, legs + [alt("A", "fly", "SPC", "TFS")], issues)
        self.assertEqual((t.options[0].start, t.options[0].end), ("lp", "em"))    # not the ferry port
        self.assertEqual(issues, [])

    def test_shared_airports_stay_between_destinations(self):
        wps = [Waypoint("zh", "Zurich", "destination", arrive=dt.date(2026, 10, 4), airport="ZRH"),
               Waypoint("hu", "Huelva", "stop", arrive=dt.date(2026, 10, 5), airport="SVQ FAO"),
               Waypoint("sc", "Santa Cruz", "stop", arrive=dt.date(2026, 10, 7), airport="TFN TFS"),
               Waypoint("lp", "La Palma", "destination", arrive=dt.date(2026, 10, 8), airport="SPC"),
               Waypoint("em", "El Medano", "destination", arrive=dt.date(2026, 10, 17), airport="TFS TFN")]
        legs = [leg("T", "zh", "hu", "train", 2000, "2026-10-05"), leg("F", "hu", "sc", "ferry", 1300, "2026-10-06"),
                leg("B", "sc", "lp", "fast_ferry", 140, "2026-10-08"), leg("C", "lp", "em", "fast_ferry", 160, "2026-10-17")]
        issues: list[Issue] = []
        t = trip_mod.build(wps, legs + [alt("A", "fly", "SVQ", "TFN")], issues)
        self.assertEqual((t.options[0].start, t.options[0].end, t.options[0].level), ("hu", "sc", "stop"))   # not past La Palma
        self.assertEqual(issues, [])

    def test_alternative_may_start_at_a_waypoints_airport(self):
        wps = [Waypoint("tf", "El Medano", "destination", arrive=dt.date(2026, 10, 17), airport="TFS TFN"),
               Waypoint("mq", "Martinique", "destination", arrive=dt.date(2026, 11, 20), airport="FDF")]
        legs = [leg("S", "tf", "mq", "sail", 5000, "2026-10-25", engine_h=20)]
        alts = [alt("F1", "fly", "TFN", "BCN", km=None, main=True), alt("F2", "fly", "BCN", "CDG", km=None),
                alt("F3", "fly", "CDG", "FDF", km=None)]
        issues: list[Issue] = []
        travel = geo.fill_km(legs + alts, wps, AIRPORTS, DETOUR, issues)
        t = trip_mod.build(wps, travel, issues)
        self.assertEqual(issues, [])
        (o,) = t.options
        self.assertEqual((o.start, o.end), ("tf", "mq"))
        self.assertEqual(t.journeys["destination"][0].option.id, "fly")
        f1 = next(r for r in o.rows if r.id == "F1")
        self.assertEqual((f1.from_, f1.from_code, f1.km_note), ("tf", "TFN", "great circle TFN–BCN"))   # TFN, not TFS

    def test_ambiguous_endpoints_take_the_shortest_span(self):
        wps = [Waypoint("z1", "Zurich", "destination", arrive=dt.date(2026, 10, 1), airport="ZRH"),
               Waypoint("lp", "La Palma", "destination", arrive=dt.date(2026, 10, 8), airport="SPC"),
               Waypoint("z2", "Zurich", "destination", arrive=dt.date(2027, 3, 1), airport="ZRH")]
        legs = [leg("L1", "z1", "lp", "ferry", 3000, "2026-10-07"), leg("L2", "lp", "z2", "ferry", 3000, "2027-02-28")]
        issues: list[Issue] = []
        t = trip_mod.build(wps, legs + [alt("A", "home", "SPC", "ZRH")], issues)
        self.assertEqual((t.options[0].start, t.options[0].end), ("lp", "z2"))   # the later Zurich, after La Palma
        self.assertEqual(issues, [])


class TestGeoAndCars(unittest.TestCase):
    def test_airport_codes(self):
        self.assertEqual(geo.airport_code("Barcelona (BCN)", {}, AIRPORTS), "BCN")
        self.assertEqual(geo.airport_code("bcn", {}, AIRPORTS), "BCN")
        self.assertEqual(geo.airport_code("la-palma", {"la-palma": "SPC"}, AIRPORTS), "SPC")
        self.assertIsNone(geo.airport_code("Paris Orly", {}, AIRPORTS))

    def test_fill_km_from_codes(self):
        wps = [Waypoint("zurich", "Zürich", "destination", airport="ZRH"), Waypoint("lp", "La Palma", "destination")]
        rows = [alt("A1", "o", "zurich", "BCN", km=None), alt("A2", "o", "BCN", "lp", km=None)]
        issues: list[Issue] = []
        out = geo.fill_km(rows, wps, AIRPORTS, DETOUR, issues)
        self.assertEqual([t.id for t in out], ["A1"])               # lp has no airport: reported, skipped
        self.assertAlmostEqual(out[0].km, 850, delta=15)
        self.assertEqual(out[0].km_note, "great circle ZRH–BCN")
        self.assertEqual([i.id for i in issues], ["A2"])

    def test_several_airports_and_fuel_based_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            w = write(tmp, "waypoints.csv", """
                id,name,type,country,arrive,depart,note,airport
                tf,El Medano,destination,Spain,2026-10-17,,,"tfs, TFN XX1"
            """)
            t = write(tmp, "travel.csv", """
                id,type,option,main,date,from,to,mode,vehicle,km,occ_max,occ_obs,fuel_l,engine_h,note
                S1,leg,,,2026-10-25,tf,mq,sail,,,,5,,20,
                T1,leg,,,2026-10-25,tf,mq,train,,,,,40,,
            """)
            issues: list[Issue] = []
            wps, travel = read_waypoints(w, issues), read_travel(t, issues)
        self.assertEqual((wps[0].airport, wps[0].airports), ("TFS TFN", ["TFS", "TFN"]))
        out = geo.fill_km(travel, wps, AIRPORTS, DETOUR, issues)
        self.assertEqual([(x.id, x.km) for x in out], [("S1", None)])   # a yacht needs no km; a train does
        self.assertEqual(sorted(i.id for i in issues), ["T1", "tf"])

    def test_km_from_coordinates(self):
        wps = [Waypoint("lc", "Los Cristianos", "stop", lat=28.0501, lon=-16.7201),
               Waypoint("em", "El Medano", "destination", lat=28.0462, lon=-16.5363)]
        bus = leg("B", "lc", "em", "bus", None, "2026-10-17")
        issues: list[Issue] = []
        (out,) = geo.fill_km([bus], wps, AIRPORTS, DETOUR, issues)
        line = geo.great_circle_km((28.0501, -16.7201), (28.0462, -16.5363))
        self.assertEqual(out.km, round(line * 1.25))
        self.assertIn("straight line × 1.25", out.km_note)
        self.assertEqual(issues, [])
        # without coordinates the leg still needs its km
        lost = leg("X", "lc", "nowhere", "bus", None, "2026-10-18")
        self.assertEqual(geo.fill_km([lost], wps, AIRPORTS, DETOUR, issues), [])
        self.assertEqual([i.id for i in issues], ["X"])

    def test_airport_list_for_the_waypoint_form(self):
        data = geo.airports_json(ROOT / "data" / "reference" / "airports.csv")
        self.assertEqual(data["countries"]["MQ"], "Martinique")
        rows = {r[0]: r for r in data["airports"]}
        self.assertEqual(rows["CDG"][3:], ["FR", 0])          # country code, size (0 = large)
        self.assertEqual(len(rows), len(AIRPORTS))

    def test_nearest_airports_stay_on_their_side_of_the_sea(self):
        index = places_mod.airport_index(ROOT / "data" / "reference" / "airports.csv")
        self.assertEqual(places_mod.nearest_airports(43.3584, -1.7744, "FR", index)[:2], ["EAS", "BIQ"])  # Hendaye
        self.assertEqual(places_mod.nearest_airports(14.4697, -60.8653, "MQ", index), ["FDF"])            # Le Marin
        self.assertEqual(places_mod.nearest_airports(28.4636, -16.2518, "ES", index)[0], "TFN")            # Santa Cruz

    def test_waypoints_found_in_the_place_lists(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            write(tmp, "countries.csv", """
                code,name,continent,places
                ES,Spain,EU,3
            """)
            write(tmp, "ES.csv", """
                name,region,lat,lon,kind,population,airports,alt
                El Médano,Canary Islands,28.0462,-16.5363,P,1000,TFS TFN,
                La Palma,Canary Islands,28.695,-17.853,I,,SPC,
                La Palma,Murcia,37.6957,-0.9672,P,2500,RMU,
            """)
            places = places_mod.Places(d)
            wps = [Waypoint("em", "El Medano", "destination", country="Spain"),
                   Waypoint("lp", "La Palma", "destination", country="Spain", airport="SPC"),
                   Waypoint("xx", "Atlantis", "stop", country="Spain")]
            issues: list[Issue] = []
            places_mod.locate(wps, places, issues)
        self.assertEqual((wps[0].lat, wps[0].lon, wps[0].airport), (28.0462, -16.5363, "TFS TFN"))
        self.assertEqual((wps[1].lat, wps[1].airport), (28.695, "SPC"))     # the island, before the village
        self.assertIsNone(wps[2].lat)
        self.assertEqual([i.id for i in issues], ["xx"])

    def test_car_class_from_vehicle_text(self):
        self.assertEqual(PROFILES.car_class("Citroën C1 (95)"), ("small", "petrol"))
        self.assertEqual(PROFILES.car_class("VW Golf TDI"), ("average", "diesel"))
        self.assertEqual(PROFILES.car_class("Toyota Yaris Hybrid"), ("small", "hybrid"))
        self.assertEqual(PROFILES.car_class("rental car"), ("average", "petrol"))

    def test_small_petrol_car_and_logged_litres(self):
        t = leg("C", "lp", "lp", "car", 300, occ_obs=2, vehicle="Citroën C1 (95)")
        p = PROFILES.resolve(t)
        self.assertEqual((p.label, p.grade), ("small petrol car", "C"))
        self.assertAlmostEqual(kg(t, p, CENTRAL, occ="observed"), 300 * 0.183 / 2, places=2)
        t2 = leg("C", "lp", "lp", "car", 300, occ_obs=2, vehicle="Citroën C1 (95)", fuel_l=18)
        p2 = PROFILES.resolve(t2)
        self.assertEqual(p2.grade, "A")
        self.assertAlmostEqual(kg(t2, p2, CENTRAL, occ="observed"), 18 * 2.90 / 2, places=2)


class TestSources(unittest.TestCase):
    def test_links_and_plain_text(self):
        text = "[Fred. Olsen fleet page](https://example.org/a) (880 passengers); [EU MRV](https://example.org/b) 2024"
        self.assertEqual(links(text), [("Fred. Olsen fleet page", "https://example.org/a"), ("EU MRV", "https://example.org/b")])
        self.assertEqual(plain(text), "Fred. Olsen fleet page (880 passengers); EU MRV 2024")

    def test_every_config_source_is_linked_once(self):
        found = PROFILES.source_links()
        self.assertEqual(len({d["url"] for d in found}), len(found))
        self.assertIn("ISO 14083:2023", [d["label"] for d in found])
        for m in PROFILES.modes.values():         # every mode default with a source cites a link
            if m.get("source") and not m["source"].startswith("Placeholder"):
                self.assertTrue(links(m["source"]), m["label"])
        for v in PROFILES.vehicles:
            self.assertTrue(links(v["source"]), v["name"])


class TestFactors(unittest.TestCase):
    TABLE = factors.table(PROFILES, {"alloc": "iso", "nonco2": "full"}, draws=300, seed=1)

    def row(self, title):
        return next(r for r in self.TABLE["rows"] if r["title"] == title)

    def test_defaults_come_from_the_config(self):
        self.assertEqual(self.row("Train")["g"], 15)
        self.assertAlmostEqual(self.row("Car")["g"], 209 / 1.6, places=1)          # average petrol car
        self.assertAlmostEqual(self.row("Sailing yacht")["g"], 3 / 100 * 3.33 / 5.5 * 1000, places=1)
        self.assertEqual(self.row("Walk")["g"], 0)
        for r in self.TABLE["rows"]:
            self.assertLessEqual(r["range"][0], r["range"][1], r["title"])

    def test_flights_and_ferries_match_the_model(self):
        t = leg("F", "a", "b", "plane", 1000)
        p = PROFILES.resolve(t)
        r = self.row("Plane, 1,000 km")
        self.assertAlmostEqual(r["g"], kg(t, p, CENTRAL, nonco2="full"), places=1)   # kg per 1000 km = g/km
        self.assertEqual([o["label"] for o in r["other"]], ["CO₂ only"])
        self.assertIn("Wide-body", self.row("Plane, 7,000 km")["basis"])
        f = self.row("Ferry")
        self.assertEqual([o["label"] for o in f["other"]], ["per passenger", "by mass"])
        self.assertTrue(f["other"][1]["g"] < f["g"] < f["other"][0]["g"])

    def test_every_named_vehicle_is_listed(self):
        named = [r["title"] for r in self.TABLE["rows"] if r["group"] == "named"]
        for v in PROFILES.vehicles:
            self.assertIn(v["name"], named)
        self.assertIn("Small petrol car", named)
        self.assertEqual(self.row("Huelva–Canarias ro-pax")["profile"], "Huelva–Canarias ro-pax")   # forced, not matched


if __name__ == "__main__":
    unittest.main()
