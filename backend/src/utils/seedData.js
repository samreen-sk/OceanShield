const env = require("../config/env");
const { connectDB, disconnectDB } = require("../config/db");
const User = require("../models/userModel");
const Report = require("../models/reportModel");
const Incident = require("../models/incidentModel");
const {
  ROLES,
  HAZARD_TYPES,
  REPORT_STATUS,
  INCIDENT_STATUS,
  SEVERITY_LEVELS
} = require("../config/constants");

const SEED_BATCH_ID = "chennai-coastal-demo-v1";

/**
 * Idempotent synthetic demo seed for Chennai coastal locations:
 * - Marina Beach (13.0500, 80.2824)
 * - Besant Nagar / Elliot's Beach (13.0002, 80.2720)
 * - Ennore (13.2115, 80.3252)
 * - Mahabalipuram (12.6260, 80.1927)
 *
 * Safeguards:
 * - Never drops collections or deletes existing real user data
 * - Requires non-production environment and ALLOW_DEMO_SEED=true (unless called explicitly in test)
 * - Marks all synthetic reports and incidents with isSynthetic: true and seedBatchId
 */
const seedDatabase = async ({ manageConnection = true } = {}) => {
  if (env.isProduction) {
    throw new Error("Refusing to run demo seed in production environment.");
  }
  if (!env.ALLOW_DEMO_SEED && !env.isTest) {
    throw new Error(
      "Demo seed blocked by safeguard. Set ALLOW_DEMO_SEED=true in .env to seed synthetic data."
    );
  }

  if (manageConnection) {
    await connectDB();
  }

  // Idempotency check: if this seedBatchId already exists, return existing summary without duplicating
  const existingIncidents = await Incident.countDocuments({ seedBatchId: SEED_BATCH_ID });
  const existingReports = await Report.countDocuments({ seedBatchId: SEED_BATCH_ID });
  if (existingIncidents > 0 || existingReports > 0) {
    console.log(
      `[Seed] Batch '${SEED_BATCH_ID}' already present (${existingReports} reports, ${existingIncidents} incidents). Skipping duplicate insert.`
    );
    if (manageConnection) await disconnectDB();
    return {
      skipped: true,
      seedBatchId: SEED_BATCH_ID,
      reportsCount: existingReports,
      incidentsCount: existingIncidents
    };
  }

  // Upsert demo users without touching any existing real users
  const upsertUser = async (name, email, password, role) => {
    let user = await User.findOne({ email });
    if (!user) {
      user = await User.create({
        name,
        email,
        passwordHash: password,
        role
      });
    }
    return user;
  };

  const adminUser = await upsertUser(
    "Chennai Coastal Command Admin",
    "admin.demo@oceanshield.local",
    "DemoAdmin@2026!",
    ROLES.ADMIN
  );
  const citizen1 = await upsertUser(
    "Karthik Fisher (Demo)",
    "karthik.demo@oceanshield.local",
    "DemoCitizen@2026!",
    ROLES.CITIZEN
  );
  const citizen2 = await upsertUser(
    "Meera Volunteer (Demo)",
    "meera.demo@oceanshield.local",
    "DemoCitizen@2026!",
    ROLES.CITIZEN
  );
  const citizen3 = await upsertUser(
    "Suresh Lifeguard (Demo)",
    "suresh.demo@oceanshield.local",
    "DemoCitizen@2026!",
    ROLES.CITIZEN
  );

  const now = Date.now();
  const hoursAgo = (h) => new Date(now - h * 3600 * 1000);

  // 1. Marina Beach Oil Spill Cluster (2 independent + 1 duplicate-like report -> HIGH severity)
  const rMarina1 = await Report.create({
    userId: citizen1._id,
    description: "Thick black oil slick washing ashore near Marina Beach lighthouse breakwater.",
    hazardType: HAZARD_TYPES.OIL_SPILL,
    location: { type: "Point", coordinates: [80.2824, 13.0500] },
    locationAccuracy: 10,
    reportedAt: hoursAgo(4),
    status: REPORT_STATUS.VERIFIED,
    predictedHazard: HAZARD_TYPES.OIL_SPILL,
    aiConfidence: 0.91,
    confidenceSignals: {
      text: 0.91,
      image: 0,
      categoryAgreement: 1.0,
      spatialAgreement: 0.85,
      temporalAgreement: 0.85,
      sourceEvidence: 0.70,
      duplicateRisk: 0.05
    },
    confidenceExplanation: "Synthetic demo corroborated oil spill report at Marina Beach.",
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const rMarina2 = await Report.create({
    userId: citizen2._id,
    description: "Strong petroleum smell and dark tarballs along Marina Beach promenade sand.",
    hazardType: HAZARD_TYPES.OIL_SPILL,
    location: { type: "Point", coordinates: [80.2832, 13.0518] },
    locationAccuracy: 12,
    reportedAt: hoursAgo(3.5),
    status: REPORT_STATUS.VERIFIED,
    predictedHazard: HAZARD_TYPES.OIL_SPILL,
    aiConfidence: 0.88,
    confidenceSignals: {
      text: 0.88,
      image: 0,
      categoryAgreement: 1.0,
      spatialAgreement: 0.85,
      temporalAgreement: 0.85,
      sourceEvidence: 0.70,
      duplicateRisk: 0.12
    },
    confidenceExplanation: "Independent second observer confirming oil sheen near Marina Beach.",
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const rMarinaDup = await Report.create({
    userId: citizen1._id,
    description: "Thick black oil slick washing ashore near Marina Beach lighthouse breakwater again.",
    hazardType: HAZARD_TYPES.OIL_SPILL,
    location: { type: "Point", coordinates: [80.2825, 13.0501] },
    locationAccuracy: 10,
    reportedAt: hoursAgo(3.2),
    status: REPORT_STATUS.DUPLICATE,
    isDuplicateCandidate: true,
    duplicateOf: rMarina1._id,
    duplicateRisk: 0.89,
    predictedHazard: HAZARD_TYPES.OIL_SPILL,
    aiConfidence: 0.91,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const incMarina = await Incident.create({
    hazardType: HAZARD_TYPES.OIL_SPILL,
    centroid: { type: "Point", coordinates: [80.2828, 13.0509] },
    severity: SEVERITY_LEVELS.HIGH,
    confidence: 0.87,
    reportIds: [rMarina1._id, rMarina2._id, rMarinaDup._id],
    status: INCIDENT_STATUS.UNDER_REVIEW,
    verificationStatus: "VERIFIED",
    verifiedBy: adminUser._id,
    verifiedAt: hoursAgo(2),
    verificationNotes: "Corroborated by two independent coastal observers at Marina Beach.",
    firstSeenAt: hoursAgo(4),
    lastSeenAt: hoursAgo(3.2),
    sourceCount: 2, // Duplicate excluded from sourceCount
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  await Report.updateMany(
    { _id: { $in: [rMarina1._id, rMarina2._id, rMarinaDup._id] } },
    { $set: { incidentId: incMarina._id } }
  );

  // 2. Besant Nagar / Elliot's Beach Plastic Pollution (LOW/MEDIUM awaiting review)
  const rBesant = await Report.create({
    userId: citizen3._id,
    description: "Heavy accumulation of plastic bottles, wrappers, and torn fishing nets on Elliot's Beach.",
    hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
    location: { type: "Point", coordinates: [80.2720, 13.0002] },
    locationAccuracy: 15,
    reportedAt: hoursAgo(6),
    status: REPORT_STATUS.PENDING,
    predictedHazard: HAZARD_TYPES.PLASTIC_POLLUTION,
    aiConfidence: 0.86,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const incBesant = await Incident.create({
    hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
    centroid: { type: "Point", coordinates: [80.2720, 13.0002] },
    severity: SEVERITY_LEVELS.LOW,
    confidence: 0.72,
    reportIds: [rBesant._id],
    status: INCIDENT_STATUS.DETECTED,
    verificationStatus: "PENDING",
    firstSeenAt: hoursAgo(6),
    lastSeenAt: hoursAgo(6),
    sourceCount: 1,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  rBesant.incidentId = incBesant._id;
  await rBesant.save();

  // 3. Ennore Creek / Coast Dead Marine Life + Algal Bloom (HIGH awaiting review)
  const rEnnore1 = await Report.create({
    userId: citizen1._id,
    description: "Dozens of dead fish and crabs washed along the Ennore creek mouth at low tide.",
    hazardType: HAZARD_TYPES.DEAD_MARINE_LIFE,
    location: { type: "Point", coordinates: [80.3252, 13.2115] },
    locationAccuracy: 12,
    reportedAt: hoursAgo(5),
    status: REPORT_STATUS.PENDING,
    predictedHazard: HAZARD_TYPES.DEAD_MARINE_LIFE,
    aiConfidence: 0.89,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const rEnnore2 = await Report.create({
    userId: citizen3._id,
    description: "Mass fish mortality floating near Ennore harbour breakwater with strong odour.",
    hazardType: HAZARD_TYPES.DEAD_MARINE_LIFE,
    location: { type: "Point", coordinates: [80.3270, 13.2140] },
    locationAccuracy: 15,
    reportedAt: hoursAgo(4.2),
    status: REPORT_STATUS.PENDING,
    predictedHazard: HAZARD_TYPES.DEAD_MARINE_LIFE,
    aiConfidence: 0.85,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const incEnnore = await Incident.create({
    hazardType: HAZARD_TYPES.DEAD_MARINE_LIFE,
    centroid: { type: "Point", coordinates: [80.3261, 13.2128] },
    severity: SEVERITY_LEVELS.MEDIUM,
    confidence: 0.82,
    reportIds: [rEnnore1._id, rEnnore2._id],
    status: INCIDENT_STATUS.DETECTED,
    verificationStatus: "PENDING",
    firstSeenAt: hoursAgo(5),
    lastSeenAt: hoursAgo(4.2),
    sourceCount: 2,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  await Report.updateMany(
    { _id: { $in: [rEnnore1._id, rEnnore2._id] } },
    { $set: { incidentId: incEnnore._id } }
  );

  // 4. Mahabalipuram High Water / Coastal Flooding (CRITICAL / HIGH scenario)
  const rMahab1 = await Report.create({
    userId: citizen2._id,
    description: "High tidal surge overtopping seawall and flooding coastal approach road at Mahabalipuram.",
    hazardType: HAZARD_TYPES.FLOOD_HIGH_WATER,
    location: { type: "Point", coordinates: [80.1927, 12.6260] },
    locationAccuracy: 10,
    reportedAt: hoursAgo(2),
    status: REPORT_STATUS.PENDING,
    predictedHazard: HAZARD_TYPES.FLOOD_HIGH_WATER,
    aiConfidence: 0.90,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const rMahab2 = await Report.create({
    userId: citizen3._id,
    description: "Seawater inundation reaching shore temple parking area and beachfront stalls.",
    hazardType: HAZARD_TYPES.FLOOD_HIGH_WATER,
    location: { type: "Point", coordinates: [80.1945, 12.6242] },
    locationAccuracy: 14,
    reportedAt: hoursAgo(1.5),
    status: REPORT_STATUS.PENDING,
    predictedHazard: HAZARD_TYPES.FLOOD_HIGH_WATER,
    aiConfidence: 0.87,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  const incMahab = await Incident.create({
    hazardType: HAZARD_TYPES.FLOOD_HIGH_WATER,
    centroid: { type: "Point", coordinates: [80.1936, 12.6251] },
    severity: SEVERITY_LEVELS.HIGH,
    confidence: 0.86,
    reportIds: [rMahab1._id, rMahab2._id],
    status: INCIDENT_STATUS.DETECTED,
    verificationStatus: "PENDING",
    firstSeenAt: hoursAgo(2),
    lastSeenAt: hoursAgo(1.5),
    sourceCount: 2,
    isSynthetic: true,
    seedBatchId: SEED_BATCH_ID
  });

  await Report.updateMany(
    { _id: { $in: [rMahab1._id, rMahab2._id] } },
    { $set: { incidentId: incMahab._id } }
  );

  console.log(
    `[Seed] Synthetic batch '${SEED_BATCH_ID}' inserted: 8 reports, 4 incidents across Marina, Besant Nagar, Ennore, and Mahabalipuram.`
  );

  if (manageConnection) {
    await disconnectDB();
  }

  return {
    skipped: false,
    seedBatchId: SEED_BATCH_ID,
    reportsCount: 8,
    incidentsCount: 4
  };
};

if (require.main === module) {
  seedDatabase({ manageConnection: true })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[Seed Error]", err.message);
      process.exit(1);
    });
}

module.exports = seedDatabase;
