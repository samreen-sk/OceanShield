import json
import os
import joblib
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    classification_report,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
)
from sklearn.model_selection import train_test_split
from sklearn.pipeline import FeatureUnion, Pipeline

HAZARD_CLASSES = [
    "OIL_SPILL",
    "PLASTIC_POLLUTION",
    "DEAD_MARINE_LIFE",
    "FLOOD_HIGH_WATER",
    "CYCLONE_STORM",
    "HARMFUL_ALGAL_BLOOM",
    "SHIP_INCIDENT",
    "OTHER",
]

# Curated, realistic coastal hazard descriptions across all 8 classes (no synthetic placeholder noise)
LABELED_TEXT_SAMPLES = {
    "OIL_SPILL": [
        "Thick black crude slick floating along the shoreline near the harbour breakwater",
        "Strong diesel and petroleum smell coming from dark iridescent sheen on the waves",
        "Sticky tarballs washing onto the sandy beach after high tide this morning",
        "Fuel leakage visible behind the anchored tanker creating rainbow streaks on the water",
        "Dark brown oily residue coating rocks and fishing boats near the jetty",
        "Heavy bunker fuel slick drifting south toward the estuary mouth",
        "Oily sludge staining the seawall and killing barnacles along the coast",
        "Greasy hydrocarbon film spreading across the surface of the coastal lagoon",
        "Leaking hydraulic oil from a port crane forming a dark patch in the basin",
        "Tar clumps scattered for two kilometers along the wet sand",
        "Fishermen reporting petroleum sheen sticking to their nets offshore",
        "Black viscous liquid pooling in tide pools near the rocky point",
        "Iridescent fuel slick spotted half a nautical mile east of the lighthouse",
        "Diesel contamination in the fishing harbour turning water dark and smelly",
        "Crude oil residue washed ashore on driftwood and coastal boulders",
        "Refined fuel sheen spreading rapidly with the afternoon sea breeze",
        "Dark slick trailing from a bilge discharge near the shipping lane",
        "Tar-like globules adhering to beachgoers feet along the promenade",
        "Contaminated seawater with visible hydrocarbon layer near the intake pipe",
        "Oily foam accumulating along the mangrove roots at low tide",
        "Slick of heavy marine fuel oil moving parallel to the coastline",
        "Petroleum odour and dark scum coating the pier pilings",
        "Spilled lubricating oil forming shiny patches around moored trawlers",
        "Blackish slick stretched across the bay after overnight bunkering",
        "Weathered oil mousse washing up near the coastal sanctuary",
        "Fuel leak from a grounded barge leaving a dark trail in the surf",
        "Tarry deposits covering pebbles along the northern beach stretch",
        "Surface sheen of petroleum visible from the coastal cliff road",
        "Oily emulsion churning in the breaking waves near the groin",
        "Dark slick threatening the shallow crabbing grounds inside the cove",
    ],
    "PLASTIC_POLLUTION": [
        "Hundreds of plastic bottles and wrappers piled along the high tide line",
        "Tangled ghost fishing nets and nylon ropes washed onto the beach",
        "Dense floating mat of polythene bags and styrofoam containers near the pier",
        "Microplastic pellets and broken packaging littering the sand dunes",
        "Discarded single use cups, straws, and food packets clogging the creek mouth",
        "Large heap of household plastic waste carried out by the river plume",
        "Broken plastic crates and synthetic rope tangled around mangrove prop roots",
        "Floating island of PET bottles and foam boxes drifting inside the harbour",
        "Beach covered in medical waste vials, plastic syringes, and wrappers",
        "Abandoned trawler nets trapping crabs and littering the rocky shore",
        "Thick band of plastic debris stretching for hundreds of meters along the surf",
        "Polystyrene fragments and bottle caps mixed into the dry sand",
        "Plastic sachets and multi-layer packaging accumulating in the rock crevices",
        "Synthetic twine and shredded tarpaulin washed ashore after rough seas",
        "Overflowing storm drain dumping plastic bags directly onto the beach",
        "Heavy accumulation of discarded footwear and plastic jugs near the outfall",
        "Floating plastic barrels and broken buoys bobbing near the reef",
        "Shoreline littered with takeaway containers and nylon fishing line",
        "Massive tangle of derelict netting snagged on the breakwater boulders",
        "Polyethylene sheets and packaging straps covering the intertidal zone",
        "Plastic debris belt visible just behind the surf line at sunrise",
        "Broken fibreglass scraps and plastic drums washed onto the spit",
        "Dense litter of beverage bottles and snack wrappers along the promenade",
        "Discarded aquaculture plastic floats piled up near the estuary",
        "Synthetic mesh bags and foam coolers scattered across the cove",
        "River mouth discharging continuous stream of plastic bottles into the sea",
        "Torn plastic sacks half buried in wet coastal sand",
        "Thick raft of floating trash blocking small boat access at the slipway",
        "Plastic cutlery and foam plates strewn across the public beach",
        "Derelict monofilament line and plastic buoys littering the tide line",
    ],
    "DEAD_MARINE_LIFE": [
        "Dozens of dead silver fish washed up along the shoreline at dawn",
        "Large deceased sea turtle with shell damage stranded on the wet sand",
        "Decomposing dolphin carcass discovered near the southern beach rocks",
        "Mass fish kill floating near the estuary mouth with foul odour",
        "Hundreds of dead sardines and crabs littering the intertidal flat",
        "Dead whale calf washed ashore after rough overnight swell",
        "Bloated fish carcasses drifting in the shallow lagoon water",
        "Several dead olive ridley turtles found along a three kilometer beach stretch",
        "Dead stingrays and pufferfish scattered along the tideline",
        "Fishermen reporting widespread dead bottom-dwelling fish in their catch",
        "Large shark carcass stranded on the sandbar near the river bar",
        "Mass mortality of mussels and clams along the rocky intertidal shelf",
        "Dead sea snakes and eels washed up after warm water anomaly",
        "Decomposing marine mammal carcass attracting scavenging birds on the beach",
        "Thousands of dead juvenile fish floating belly up in the backwater",
        "Two dead porpoises spotted near the harbour entrance channel",
        "Dead reef fish washing ashore following suspected oxygen depletion",
        "Rotting fish pile along the breakwater emitting strong ammonia smell",
        "Stranded dead sea cow found near the seagrass bed",
        "Sudden die-off of mullet and catfish along the brackish creek",
        "Dead octopuses and squid stranded on the low tide mudflat",
        "Carcass of a large sea turtle entangled in rope on the beach",
        "Dead pelagic fish drifting into the bay with the incoming tide",
        "Severe fish kill inside the enclosed coastal basin",
        "Dead seabirds and fish found together along the outer sandspit",
        "Unexplained mass stranding of dead crabs along the shoreline",
        "Decomposing ray and several dead snappers near the fishing landing",
        "Large number of dead anchovies coating the high water mark",
        "Dead sea turtle hatchlings scattered near the seawall",
        "Floating dead fish carpet extending along the calm harbour edge",
    ],
    "FLOOD_HIGH_WATER": [
        "Seawater overtopping the coastal road and flooding nearby houses",
        "Unusually high spring tide submerging the beachfront promenade",
        "Storm surge pushing knee-deep saltwater into low-lying fishing huts",
        "Coastal flooding blocking the main shore highway after high tide",
        "Backwater overflowing embankments and inundating coastal streets",
        "High water level entering ground floor shops along the marine drive",
        "Tidal inundation washing away temporary stalls on the beach",
        "Saltwater intrusion flooding freshwater wells near the shore",
        "Waves breaching the seawall and pooling across the parking lot",
        "King tide submerging the boat ramp and surrounding coastal park",
        "Floodwater from overflowing estuary mixing with incoming sea surge",
        "Waist-deep water reported in low coastal settlements during high tide",
        "Erosion and high water cutting off the access road to the fishing village",
        "Coastal culvert backing up as high sea level blocks drainage",
        "Rapidly rising tide flooding the jetty and fish auction hall",
        "Seawater pouring over the sand berm into the coastal residential lane",
        "Submerged coastal footpath with strong shoreward current",
        "High water flooding electric transformers near the beachfront",
        "Inundation of coastal salt pans and low-lying agricultural plots",
        "Tidal surge entering coastal temple courtyard and nearby alleys",
        "Waterlogged coastal stretch after consecutive high tide breaches",
        "Sea level visibly higher than normal spilling onto the boardwalk",
        "Flooded coastal bus stop and submerged parked motorbikes near shore",
        "Overtopped coastal dyke allowing seawater into the marshland",
        "High tide waves reaching the compound walls of beachfront homes",
        "Continuous seawater inundation in the low-lying harbour ward",
        "Coastal floodwater carrying sand and mud onto the paved avenue",
        "Submerged pier deck with waves lapping over the mooring bollards",
        "Flash coastal flooding triggered by combined rain and high tide",
        "Estuary banks breached causing saltwater flooding in nearby lanes",
    ],
    "CYCLONE_STORM": [
        "Severe cyclonic winds tearing roofs off coastal sheds with huge waves",
        "Dangerous storm swell and gale-force winds battering the coastline",
        "Heavy squalls and four-meter breaking waves pounding the harbour wall",
        "Approaching tropical cyclone causing violent sea state and uprooted trees",
        "Extreme wind gusts blowing sand and sea spray across the coastal highway",
        "Rough cyclonic sea slamming fishing boats against the concrete jetty",
        "Dark storm clouds, lightning, and violent surf developing offshore",
        "Coastal cyclone landfall bringing torrential rain and destructive gusts",
        "High destructive waves snapping mooring lines at the small craft harbour",
        "Violent gale whipping whitecaps and blinding sea spray along the promenade",
        "Cyclonic depression intensifying with roaring surf and falling pressure",
        "Storm force winds toppling coastal lampposts and power lines",
        "Massive storm waves crashing over the outer lighthouse breakwater",
        "Severe coastal squall line with dangerous rip currents and high swell",
        "Hurricane-strength gusts forcing evacuation of beachfront huts",
        "Churning brown storm surf eroding the beach cliff rapidly",
        "Barometric drop and howling onshore winds ahead of cyclone eye",
        "Towering storm swells closing the port channel to all vessels",
        "Violent thunderstorm squall with sixty knot gusts over the bay",
        "Cyclone outer bands lashing the coast with horizontal rain and surge",
        "Extreme sea swell tossing heavy boulders onto the coastal road",
        "Gale winds blowing away thatched shelters along the fishing coast",
        "Deepening coastal storm producing dangerous cross-waves offshore",
        "Roaring wind and relentless heavy surf hammering the seawall",
        "Tropical storm conditions with flooded streets and downed trees",
        "High wave alert as cyclonic swell builds above five meters",
        "Fierce onshore gale driving foam and debris inland",
        "Storm battered coastline with damaged signage and fallen palms",
        "Severe maritime gale making visibility near zero along the shore",
        "Cyclone eyewall gusts ripping corrugated sheets near the port",
    ],
    "HARMFUL_ALGAL_BLOOM": [
        "Bright green scum and thick algal mat covering the bay surface",
        "Red tide discoloration turning coastal seawater rusty brown",
        "Strong musty odour and slimy green bloom along the shallow shore",
        "Dense phytoplankton bloom causing glowing bioluminescence and scum",
        "Murky reddish-brown water patch stretching along the beach",
        "Thick blue-green algae floating in the sheltered harbour cove",
        "Discolored yellow-brown seawater irritating swimmers eyes and skin",
        "Algal bloom depleting oxygen and turning lagoon water pea-soup green",
        "Foamy brownish scum from decaying algae piling up on the wet sand",
        "Patchy crimson water visible offshore near the shellfish beds",
        "Cyanobacterial bloom spreading across the warm brackish estuary",
        "Slimy green filaments coating rocks and boat hulls in the marina",
        "Toxic red tide warning suspected as water turns dark mahogany",
        "Thick surface scum of microalgae blocking sunlight in the shallow bay",
        "Unusual olive-green water discoloration drifting toward the intake",
        "Foul smelling algal froth washing onto the beach during ebb tide",
        "Dense bloom of dinoflagellates staining the surf pinkish brown",
        "Bright emerald streaks in the seawater accompanied by dead small fish",
        "Floating mats of filamentous algae choking the tidal creek",
        "Rust-colored bloom patch expanding rapidly in calm sunny weather",
        "Greenish turbidity and surface film across the coastal aquaculture pond",
        "Heavy algal discoloration noticed from the pier stretching seaward",
        "Slimy organic foam generated by decaying phytoplankton bloom",
        "Reddish water plume hugging the coastline for three kilometers",
        "Thick algae layer clinging to fishing nets hauled from shallow water",
        "Dark green water patch with fishy rotting odour near the seawall",
        "Sudden bloom of nuisance seaweed and microalgae in the cove",
        "Yellowish-green water surface foam accumulating near the groin",
        "Algal scum coating mangrove pneumatophores along the creek",
        "Widespread water discoloration consistent with harmful algal bloom",
    ],
    "SHIP_INCIDENT": [
        "Cargo vessel ran aground on the shallow sandbar outside the harbour",
        "Two fishing trawlers collided near the port entrance channel",
        "Small tugboat listing heavily and taking on water near the jetty",
        "Disabled container ship drifting without engine power toward the reef",
        "Capsized wooden fishing boat spotted half a mile off the beach",
        "Barge broke loose from its towline and struck the breakwater",
        "Smoke billowing from the engine room of an anchored coastal tanker",
        "Stranded vessel tilted at thirty degrees on the rocky shoal",
        "Supply boat hull breached after hitting submerged piling in fog",
        "Distress flare sighted from a stalled yacht drifting in rough seas",
        "Coaster ship dragging anchor toward the shallow surf zone",
        "Sunken trawler mast sticking out of the water near the fairway",
        "Collision between pilot launch and bulk carrier in the outer channel",
        "Grounded dredger blocking half of the navigable estuary channel",
        "Fishing vessel on fire offshore with crew abandoning ship",
        "Runaway unmanned barge drifting dangerously near moored boats",
        "Tanker experiencing steering failure two miles off the lighthouse",
        "Half-submerged wreck creating navigation hazard near the pier",
        "Passenger ferry scraped the channel shoal and stopped",
        "Trawler engine failure leaving vessel rolling in heavy cross-swell",
        "Ship anchor chain snapped causing vessel to drift toward shore",
        "Cargo containers fell overboard from a pitching feeder ship",
        "Vessel grounded at low tide waiting for tug assistance",
        "Small catamaran overturned in the harbour entrance wake",
        "Damaged bow visible on coastal freighter entering port slowly",
        "Sinking fishing boat sending mayday near the outer buoy",
        "Barge crane collapsed onto deck while moored at the berth",
        "Tug and tow tangled near the narrow bridge channel",
        "Abandoned derelict ship hull drifting into shallow coastal waters",
        "Merchant vessel stuck on mudbank outside the river bar",
    ],
    "OTHER": [
        "Broken concrete stairs and collapsed railing on the public beach access",
        "Loud underwater blasting noise heard from nearby coastal construction",
        "Strong rip current pulling swimmers sideways near the southern flag",
        "Thick industrial foam of unknown origin blowing off the surf",
        "Collapsed seawall section leaving exposed rebar along the walkway",
        "Unidentified metal barrel washed ashore with faded warning label",
        "Dark muddy sediment plume discharging from coastal dredging pipe",
        "Strange chemical smell in the air near the coastal outfall",
        "Large tree trunks and logs creating hazard in the surf zone",
        "Broken navigation buoy washed up onto the sandbar",
        "Sinking sand and sudden erosion undermining the beach watchtower",
        "Unknown white powdery substance dumped near the coastal dunes",
        "Damaged pier walkway with missing wooden planks over water",
        "Unusual thermal warm water discharge steaming near the shore",
        "Jellyfish swarm sting incidents reported by lifeguards today",
        "Submerged rusted pipeline exposed after beach sand shifted",
        "Thick sea fog reducing coastal visibility below fifty meters",
        "Illegal sand mining trucks operating on the coastal dune belt",
        "Broken glass bottles scattered across the sandy play area",
        "Rusted anchor and heavy chain half-buried in shallow swimming area",
        "Unmarked dredging barge pumping murky silt close to shore",
        "Exposed sharp rocks after sudden sandbar shift at the beach",
        "Malfunctioning coastal siren testing or false alarm near harbour",
        "Deadwood and thorny branches piled across the emergency access ramp",
        "Unknown foul-smelling liquid seeping from coastal storm drain",
        "Collapsed coastal billboard hanging over the pedestrian path",
        "Unusual sudden whirlpool eddy observed near the intake structure",
        "Shifting sandbar blocking traditional boat landing corridor",
        "Vandalized coastal weather station equipment on the breakwater",
        "Unexplained milky white water patch near the desalination outfall",
    ],
}


def build_dataset():
    texts = []
    labels = []
    for label, samples in LABELED_TEXT_SAMPLES.items():
        for text in samples:
            texts.append(text)
            labels.append(label)
    return texts, labels


def train_and_evaluate():
    texts, labels = build_dataset()
    X_train, X_test, y_train, y_test = train_test_split(
        texts,
        labels,
        test_size=0.2,
        random_state=42,
        stratify=labels,
    )

    pipeline = Pipeline(
        [
            (
                "features",
                FeatureUnion(
                    [
                        (
                            "word_tfidf",
                            TfidfVectorizer(
                                lowercase=True,
                                ngram_range=(1, 2),
                                max_features=6000,
                                sublinear_tf=True,
                            ),
                        ),
                        (
                            "char_tfidf",
                            TfidfVectorizer(
                                lowercase=True,
                                analyzer="char_wb",
                                ngram_range=(3, 5),
                                max_features=8000,
                                sublinear_tf=True,
                            ),
                        ),
                    ]
                ),
            ),
            (
                "clf",
                LogisticRegression(
                    max_iter=1000,
                    C=5.0,
                    class_weight="balanced",
                    random_state=42,
                ),
            ),
        ]
    )

    pipeline.fit(X_train, y_train)
    y_pred = pipeline.predict(X_test)

    acc = float(accuracy_score(y_test, y_pred))
    prec_macro = float(precision_score(y_test, y_pred, average="macro", zero_division=0))
    rec_macro = float(recall_score(y_test, y_pred, average="macro", zero_division=0))
    f1_macro = float(f1_score(y_test, y_pred, average="macro", zero_division=0))
    cm = confusion_matrix(y_test, y_pred, labels=HAZARD_CLASSES).tolist()
    report = classification_report(
        y_test, y_pred, labels=HAZARD_CLASSES, output_dict=True, zero_division=0
    )

    base_dir = os.path.dirname(os.path.abspath(__file__))
    models_dir = os.path.join(base_dir, "models")
    os.makedirs(models_dir, exist_ok=True)
    model_path = os.path.join(models_dir, "text_classifier.joblib")
    metrics_path = os.path.join(models_dir, "text_metrics.json")

    joblib.dump(pipeline, model_path)

    metrics = {
        "model": "TfidfVectorizer + LogisticRegression",
        "model_version": "text-tfidf-logreg-v2.0.0",
        "total_samples": len(texts),
        "train_samples": len(X_train),
        "test_samples": len(X_test),
        "classes": HAZARD_CLASSES,
        "accuracy": round(acc, 4),
        "precision_macro": round(prec_macro, 4),
        "recall_macro": round(rec_macro, 4),
        "f1_macro": round(f1_macro, 4),
        "confusion_matrix": cm,
        "per_class": {
            cls: {
                "precision": round(report[cls]["precision"], 4),
                "recall": round(report[cls]["recall"], 4),
                "f1": round(report[cls]["f1-score"], 4),
                "support": int(report[cls]["support"]),
            }
            for cls in HAZARD_CLASSES
        },
    }

    with open(metrics_path, "w", encoding="utf-8") as f:
        json.dump(metrics, f, indent=2)

    print(f"Saved text classifier to {model_path}")
    print(f"Accuracy: {metrics['accuracy']} | Macro-F1: {metrics['f1_macro']}")
    return metrics


if __name__ == "__main__":
    train_and_evaluate()
