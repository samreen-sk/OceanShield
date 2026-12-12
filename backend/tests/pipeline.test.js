process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://localhost:27017/oceanshield_test";
process.env.JWT_SECRET = "test_jwt_secret_key_for_oceanshield_integration_tests_32chars";
process.env.JWT_REFRESH_SECRET = "test_refresh_secret_key_for_oceanshield_integration_tests_32";
process.env.RATE_LIMIT_MAX = "1000";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.REPORT_RATE_LIMIT_MAX = "1000";

const mongoose = require("mongoose");
const request = require("supertest");

const app = require("../src/app");
const { ensureGeospatialIndexes } = require("../src/config/db");
const User = require("../src/models/userModel");
const Report = require("../src/models/reportModel");
const Incident = require("../src/models/incidentModel");
const Feedback = require("../src/models/feedbackModel");
const AuditLog = require("../src/models/auditLogModel");
const aiService = require("../src/services/aiService");
const { processReportPipeline, recoverStuckProcessingReports } = require("../src/jobs/aiProcessingJob");
const { detectDuplicateReport } = require("../src/utils/duplicateDetector");
const { calculateConfidence, computeModalityAgreementScore } = require("../src/utils/confidenceCalculator");
const { calculateSeverity } = require("../src/utils/severityCalculator");
const { resolveIncidentTransition } = require("../src/validators/incidentValidator");
const { HAZARD_TYPES, REPORT_STATUS, INCIDENT_STATUS, SEVERITY_LEVELS } = require("../src/config/constants");

describe("OceanShield Comprehensive Pipeline, AI, Clustering & Lifecycle Tests", () => {
  let citizen1;
  let citizen2;
  let adminUser;
  let citizen1Token;
  let adminToken;

  beforeAll(async () => {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      Feedback.deleteMany({}),
      AuditLog.deleteMany({})
    ]);
    await ensureGeospatialIndexes();

    const reg1 = await request(app).post("/api/v1/auth/register").send({
      name: "Pipeline Citizen 1",
      email: "pipe1@example.com",
      password: "Password@123"
    });
    citizen1Token = reg1.body.data.tokens.accessToken;
    citizen1 = await User.findOne({ email: "pipe1@example.com" });

    await request(app).post("/api/v1/auth/register").send({
      name: "Pipeline Citizen 2",
      email: "pipe2@example.com",
      password: "Password@123"
    });
    citizen2 = await User.findOne({ email: "pipe2@example.com" });

    adminUser = await User.create({
      name: "Pipeline Admin",
      email: "pipe.admin@oceanshield.gov",
      passwordHash: "AdminPass@123",
      role: "ADMIN"
    });
    const adminLogin = await request(app).post("/api/v1/auth/login").send({
      email: "pipe.admin@oceanshield.gov",
      password: "AdminPass@123"
    });
    adminToken = adminLogin.body.data.tokens.accessToken;
  });

  afterAll(async () => {
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      Feedback.deleteMany({}),
      AuditLog.deleteMany({})
    ]);
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([Report.deleteMany({}), Incident.deleteMany({}), Feedback.deleteMany({})]);
  });

  // 1. Strict coordinates & invalid dates
  it("rejects malformed coordinates (13.05abc, empty string) and invalid incident dates", async () => {
    const badCoordRes = await request(app)
      .post("/api/v1/reports")
      .set("Authorization", `Bearer ${citizen1Token}`)
      .send({
        description: "Oil slick near harbour",
        hazardType: HAZARD_TYPES.OIL_SPILL,
        latitude: "13.05abc",
        longitude: "80.28"
      });
    expect(badCoordRes.statusCode).toBe(400);

    const emptyCoordRes = await request(app)
      .post("/api/v1/reports")
      .set("Authorization", `Bearer ${citizen1Token}`)
      .send({
        description: "Oil slick near harbour",
        hazardType: HAZARD_TYPES.OIL_SPILL,
        latitude: "",
        longitude: "80.28"
      });
    expect(emptyCoordRes.statusCode).toBe(400);

    const badDateRes = await request(app).get("/api/v1/incidents?startDate=not-a-date");
    expect(badDateRes.statusCode).toBe(400);
  });

  // 2. AI success, text-only, image-only, multimodal agreement & disagreement, multi-image
  it("handles AI multimodal agreement, disagreement, and multi-image metadata", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.OIL_SPILL,
      confidence: 0.62,
      fusionConfidence: 0.62,
      finalPrediction: { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.62, source: "DISAGREE" },
      modalityAgreement: "DISAGREE",
      requiresHumanReview: true,
      textPrediction: { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.85, probabilities: { OIL_SPILL: 0.85 } },
      imagePrediction: { hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.65, isUnknown: false, probabilities: { PLASTIC_POLLUTION: 0.65 } },
      imagePredictions: [
        { filename: "img1.jpg", hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.65, isUnknown: false, error: null },
        { filename: "img2.jpg", hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.55, isUnknown: false, error: null }
      ],
      modelVersion: { text: "v2", image: "v1", fusion: "v2" },
      aiAvailable: true,
      isFallback: false,
      error: null
    });

    const r = await Report.create({
      userId: citizen1._id,
      description: "Dark oily patch with floating bottles near pier",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      media: [
        { type: "video", url: "http://localhost/uploads/clip.mp4", filename: "clip.mp4", mimeType: "video/mp4", sizeBytes: 1000 }
      ],
      location: { type: "Point", coordinates: [80.28, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });

    const result = await processReportPipeline(r._id);
    expect(result.report.aiAvailable).toBe(true);
    expect(result.report.modalityAgreement).toBe("DISAGREE");
    expect(result.report.imagePredictions).toHaveLength(2);
    expect(result.report.unsupportedMedia).toHaveLength(1);
    expect(result.report.unsupportedMedia[0].reason).toMatch(/not supported/i);
    expect(result.report.lastProcessingError).toBeNull();
  });

  // 3. AI unavailable / timeout preserves error & sets fallback flags
  it("records AI unavailable/timeout cleanly without clearing error and still clusters report", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: null,
      confidence: null,
      fusionConfidence: null,
      finalPrediction: { hazard: null, confidence: null, source: "UNAVAILABLE" },
      modalityAgreement: "UNAVAILABLE",
      textPrediction: { hazard: null, confidence: null, isFallback: true, error: "timeout of 10000ms exceeded" },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: { text: null, image: null, fusion: "node-fallback-v1" },
      aiAvailable: false,
      isFallback: true,
      error: "timeout of 10000ms exceeded"
    });

    const r = await Report.create({
      userId: citizen1._id,
      description: "Thick crude oil spill drifting toward beach",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.28, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });

    const result = await processReportPipeline(r._id);
    expect(result.report.aiAvailable).toBe(false);
    expect(result.report.aiFallbackUsed).toBe(true);
    expect(result.report.lastProcessingError).toContain("timeout");
    expect(result.report.status).toBe(REPORT_STATUS.PENDING);
    expect(result.incident).not.toBeNull();
  });

  // 4. Duplicate detection scenarios
  it("distinguishes confirmed duplicate, independent corroboration, unrelated nearby, and distant reports", async () => {
    const rOrig = await Report.create({
      userId: citizen1._id,
      description: "Heavy black crude oil slick washing onto Marina Beach breakwater",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2824, 13.05] },
      status: REPORT_STATUS.PENDING
    });

    // Identical nearby from same user -> CONFIRMED duplicate
    const rSameUserDup = await Report.create({
      userId: citizen1._id,
      description: "Heavy black crude oil slick washing onto Marina Beach breakwater",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2825, 13.0501] },
      status: REPORT_STATUS.PROCESSING
    });
    const dupRes = await detectDuplicateReport(rSameUserDup);
    expect(dupRes.duplicateStatus).toBe("CONFIRMED");
    expect(dupRes.isDuplicateCandidate).toBe(true);
    expect(dupRes.independentSupportCount).toBe(0);

    // Different hazard at same location -> NOT duplicate and NOT independent support
    const rDiffHazard = await Report.create({
      userId: citizen2._id,
      description: "Plastic bottles and wrappers piled near Marina Beach breakwater",
      hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
      location: { type: "Point", coordinates: [80.2824, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });
    const diffHazardRes = await detectDuplicateReport(rDiffHazard);
    expect(diffHazardRes.duplicateStatus).toBe("NONE");
    expect(diffHazardRes.independentSupportCount).toBe(0);

    // Similar text but > 2km away (5km) -> NOT duplicate
    const rFar = await Report.create({
      userId: citizen2._id,
      description: "Heavy black crude oil slick washing onto Marina Beach breakwater",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.33, 13.09] },
      status: REPORT_STATUS.PROCESSING
    });
    const farRes = await detectDuplicateReport(rFar);
    expect(farRes.duplicateStatus).toBe("NONE");

    // Different user, different wording, same hazard & nearby -> Independent corroboration
    const rCorrob = await Report.create({
      userId: citizen2._id,
      description: "Strong diesel odour and tarballs staining fishing nets near lighthouse",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.284, 13.052] },
      status: REPORT_STATUS.PROCESSING
    });
    const corrobRes = await detectDuplicateReport(rCorrob);
    expect(corrobRes.duplicateStatus).toBe("NONE");
    expect(corrobRes.independentSupportCount).toBe(1);
    expect(rOrig._id).toBeDefined();
  });

  // 5. Cross-category clustering vs non-merging of unrelated same-hazard events
  it("clusters compatible cross-category hazards (OIL_SPILL + SHIP_INCIDENT) and separates unrelated events", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.SHIP_INCIDENT,
      confidence: 0.85,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.SHIP_INCIDENT, confidence: 0.85 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    const rShip = await Report.create({
      userId: citizen1._id,
      description: "Grounded tanker leaking fuel near harbour breakwater",
      hazardType: HAZARD_TYPES.SHIP_INCIDENT,
      location: { type: "Point", coordinates: [80.2824, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });
    const res1 = await processReportPipeline(rShip._id);

    const rOil = await Report.create({
      userId: citizen2._id,
      description: "Fuel oil slick spreading from grounded tanker near breakwater",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2835, 13.051] },
      status: REPORT_STATUS.PROCESSING
    });
    const res2 = await processReportPipeline(rOil._id);
    expect(res2.incident._id.toString()).toBe(res1.incident._id.toString());

    // Unrelated oil spill 4km away & 18 hours later with completely different description -> separate incident
    const rUnrelated = await Report.create({
      userId: citizen2._id,
      description: "Tarballs spotted along quiet southern cove",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2824, 13.086] }, // ~4km north
      reportedAt: new Date(Date.now() + 18 * 60 * 60 * 1000),
      status: REPORT_STATUS.PROCESSING
    });
    const res3 = await processReportPipeline(rUnrelated._id);
    expect(res3.incident._id.toString()).not.toBe(res1.incident._id.toString());
  });

  // 6. Concurrent processing lock & concurrent incident creation
  it("prevents duplicate workers on same report and merges concurrent reports cleanly", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.PLASTIC_POLLUTION,
      confidence: 0.8,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.8 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    const r1 = await Report.create({
      userId: citizen1._id,
      description: "Plastic bottles washed onto beach shore",
      hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
      location: { type: "Point", coordinates: [80.272, 13.0] },
      status: REPORT_STATUS.PROCESSING
    });

    const [p1, p2] = await Promise.all([
      processReportPipeline(r1._id),
      processReportPipeline(r1._id)
    ]);
    // Only one worker claims and processes it
    expect([p1, p2].filter(Boolean)).toHaveLength(1);

    const r2 = await Report.create({
      userId: citizen2._id,
      description: "Nylon fishing nets and foam littering beach shore",
      hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
      location: { type: "Point", coordinates: [80.273, 13.001] },
      status: REPORT_STATUS.PROCESSING
    });
    await processReportPipeline(r2._id);

    const incidents = await Incident.find({});
    expect(incidents).toHaveLength(1);
    expect(incidents[0].sourceCount).toBe(2);
  });

  // 7. Severity levels LOW, MEDIUM, HIGH, CRITICAL
  it("computes LOW, MEDIUM, HIGH, and CRITICAL severity levels properly", () => {
    expect(
      calculateSeverity({ hazardType: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.8, sourceCount: 1 })
    ).toBe(SEVERITY_LEVELS.LOW);

    expect(
      calculateSeverity({ hazardType: HAZARD_TYPES.DEAD_MARINE_LIFE, confidence: 0.9, sourceCount: 2 })
    ).toBe(SEVERITY_LEVELS.MEDIUM);

    expect(
      calculateSeverity({ hazardType: HAZARD_TYPES.OIL_SPILL, confidence: 0.9, sourceCount: 3 })
    ).toBe(SEVERITY_LEVELS.HIGH);

    expect(
      calculateSeverity({
        hazardType: HAZARD_TYPES.CYCLONE_STORM,
        confidence: 0.95,
        sourceCount: 5,
        spatialSpreadMeters: 3000,
        durationHours: 14,
        evidenceCount: 3
      })
    ).toBe(SEVERITY_LEVELS.CRITICAL);
  });

  // 8. Report edit reprocessing & delete incident cleanup (no orphan incident)
  it("reprocesses report on edit and cleans up empty orphan incident on delete", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.OIL_SPILL,
      confidence: 0.85,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.85 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    const r = await Report.create({
      userId: citizen1._id,
      description: "Initial oil sheen spotted near pier",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.28, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });
    const proc = await processReportPipeline(r._id);
    const incId = proc.incident._id;

    // Edit description -> invalidates predictions & sets PROCESSING
    const patchRes = await request(app)
      .patch(`/api/v1/reports/${r._id}`)
      .set("Authorization", `Bearer ${citizen1Token}`)
      .send({ description: "Updated: massive diesel slick spreading across bay" });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.body.data.report.status).toBe(REPORT_STATUS.PROCESSING);

    // Wait briefly for setImmediate reprocessing
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterReproc = await Report.findById(r._id);
    expect(afterReproc.status).toBe(REPORT_STATUS.PENDING);
    expect(afterReproc.incidentId).not.toBeNull();

    // Delete report -> removes empty orphan incident
    const delRes = await request(app)
      .delete(`/api/v1/reports/${r._id}`)
      .set("Authorization", `Bearer ${citizen1Token}`);
    expect(delRes.statusCode).toBe(200);

    const orphan = await Incident.findById(afterReproc.incidentId);
    expect(orphan).toBeNull();
    const oldOrphan = await Incident.findById(incId);
    expect(oldOrphan).toBeNull();
  });

  // 9. Incident state transition validation & feedback/audit endpoints
  it("enforces central incident state transitions and supports feedback & audit-logs endpoints", async () => {
    const mockInc = { status: INCIDENT_STATUS.DETECTED, verificationStatus: "PENDING" };

    expect(resolveIncidentTransition(mockInc, { status: INCIDENT_STATUS.RESOLVED }).valid).toBe(false);
    expect(resolveIncidentTransition(mockInc, { status: INCIDENT_STATUS.UNDER_REVIEW }).valid).toBe(false);
    expect(resolveIncidentTransition(mockInc, { verificationStatus: "VERIFIED", status: INCIDENT_STATUS.RESOLVED }).valid).toBe(false);

    const rej = resolveIncidentTransition(mockInc, { status: INCIDENT_STATUS.REJECTED });
    expect(rej.valid).toBe(true);
    expect(rej.nextVerificationStatus).toBe("REJECTED");
    expect(rej.clearVerifiedMeta).toBe(true);

    const ver = resolveIncidentTransition(mockInc, { verificationStatus: "VERIFIED" });
    expect(ver.valid).toBe(true);
    expect(ver.nextStatus).toBe(INCIDENT_STATUS.UNDER_REVIEW);
    expect(ver.setVerifiedMeta).toBe(true);

    // Feedback & Audit Logs API
    const r = await Report.create({
      userId: citizen1._id,
      description: "Test report for feedback",
      hazardType: HAZARD_TYPES.OTHER,
      location: { type: "Point", coordinates: [80.28, 13.05] },
      status: REPORT_STATUS.PENDING
    });

    const fbMissing = await request(app)
      .post("/api/v1/feedback")
      .set("Authorization", `Bearer ${citizen1Token}`)
      .send({ reportId: new mongoose.Types.ObjectId().toString(), comment: "Does not exist" });
    expect(fbMissing.statusCode).toBe(404);

    const fbOk = await request(app)
      .post("/api/v1/feedback")
      .set("Authorization", `Bearer ${citizen1Token}`)
      .send({ reportId: r._id.toString(), comment: "Confirmed location" });
    expect(fbOk.statusCode).toBe(201);

    const fbList = await request(app)
      .get("/api/v1/feedback")
      .set("Authorization", `Bearer ${citizen1Token}`);
    expect(fbList.statusCode).toBe(200);
    expect(fbList.body.data.feedback).toHaveLength(1);

    const auditRes = await request(app)
      .get("/api/v1/admin/audit-logs")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(auditRes.statusCode).toBe(200);
    expect(Array.isArray(auditRes.body.data.logs)).toBe(true);
  });

  // 10. Modality agreement helper
  it("does not treat low-confidence AI predictions as strong disagreement", () => {
    const lowConfDisagree = computeModalityAgreementScore(
      { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.35 },
      { hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.40, isUnknown: false }
    );
    const highConfDisagree = computeModalityAgreementScore(
      { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.90 },
      { hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.88, isUnknown: false }
    );
    expect(lowConfDisagree.status).toBe("DISAGREE");
    expect(highConfDisagree.status).toBe("DISAGREE");
    expect(lowConfDisagree.score).toBeGreaterThan(highConfDisagree.score);

    const conf = calculateConfidence({ text: 0.8, image: null, modalityAgreement: null });
    expect(conf.confidence).toBeGreaterThan(0.5);
  });

  // 11. Cross-grid-boundary concurrent reports (no VersionError, single incident)
  it("clusters concurrent reports across grid boundaries into one incident without VersionError", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.OIL_SPILL,
      confidence: 0.88,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.OIL_SPILL, confidence: 0.88 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    // Opposite sides of lat*20 / lng*20 boundary (13.025 / 80.250) within ~30 meters
    const rA = await Report.create({
      userId: citizen1._id,
      description: "Oil sheen drifting near southern harbour wall",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2499, 13.0249] },
      status: REPORT_STATUS.PROCESSING
    });
    const rB = await Report.create({
      userId: citizen2._id,
      description: "Diesel slick spotted by fishing boats near harbour wall",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2501, 13.0251] },
      status: REPORT_STATUS.PROCESSING
    });

    const [resA, resB] = await Promise.all([
      processReportPipeline(rA._id),
      processReportPipeline(rB._id)
    ]);

    expect(resA).not.toBeNull();
    expect(resB).not.toBeNull();
    expect(resA.incident._id.toString()).toBe(resB.incident._id.toString());

    const incidents = await Incident.find({});
    expect(incidents).toHaveLength(1);
    expect(incidents[0].sourceCount).toBe(2);
    expect(incidents[0].reportIds).toHaveLength(2);
  });

  // 12. Admin marking report DUPLICATE recalculates incident & invalid incidentId returns 400
  it("recalculates incident sourceCount when admin marks a report DUPLICATE and rejects invalid incidentId query", async () => {
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.PLASTIC_POLLUTION,
      confidence: 0.82,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.PLASTIC_POLLUTION, confidence: 0.82 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    const r1 = await Report.create({
      userId: citizen1._id,
      description: "Plastic bottles piled on Marina shore",
      hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
      location: { type: "Point", coordinates: [80.282, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });
    const r2 = await Report.create({
      userId: citizen2._id,
      description: "Floating foam and wrappers near Marina shore",
      hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
      location: { type: "Point", coordinates: [80.2825, 13.0505] },
      status: REPORT_STATUS.PROCESSING
    });
    const p1 = await processReportPipeline(r1._id);
    await processReportPipeline(r2._id);

    let inc = await Incident.findById(p1.incident._id);
    expect(inc.sourceCount).toBe(2);

    const markDupRes = await request(app)
      .patch(`/api/v1/reports/${r2._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: REPORT_STATUS.DUPLICATE });
    expect(markDupRes.statusCode).toBe(200);

    inc = await Incident.findById(p1.incident._id);
    expect(inc.sourceCount).toBe(1);

    const badFilter = await request(app).get("/api/v1/reports?incidentId=not-a-valid-id");
    expect(badFilter.statusCode).toBe(400);
  });

  // 13. Terminal FAILED state after 3 consecutive pipeline failures
  it("transitions report to terminal FAILED status after MAX_PROCESSING_ATTEMPTS failures", async () => {
    const incidentService = require("../src/services/incidentService");
    jest.spyOn(incidentService, "clusterReportToIncident").mockRejectedValue(new Error("Simulated DB cluster failure"));
    jest.spyOn(aiService, "getMultimodalPrediction").mockResolvedValue({
      hazard: HAZARD_TYPES.OTHER,
      confidence: 0.7,
      modalityAgreement: "TEXT_ONLY",
      textPrediction: { hazard: HAZARD_TYPES.OTHER, confidence: 0.7 },
      imagePrediction: null,
      imagePredictions: [],
      modelVersion: {},
      aiAvailable: true,
      isFallback: false
    });

    const r = await Report.create({
      userId: citizen1._id,
      description: "Broken concrete seawall stairs",
      hazardType: HAZARD_TYPES.OTHER,
      location: { type: "Point", coordinates: [80.28, 13.05] },
      status: REPORT_STATUS.PROCESSING
    });

    await processReportPipeline(r._id);
    await processReportPipeline(r._id);
    await processReportPipeline(r._id);

    const finalDoc = await Report.findById(r._id);
    expect(finalDoc.processingAttempts).toBe(3);
    expect(finalDoc.status).toBe(REPORT_STATUS.FAILED);
    expect(finalDoc.lastProcessingError).toContain("Simulated DB cluster failure");
  });

  // 14. Map date filter validation (markers & heatmap)
  it("validates startDate and endDate on map markers and heatmap endpoints", async () => {
    await Incident.create({
      hazardType: HAZARD_TYPES.OIL_SPILL,
      centroid: { type: "Point", coordinates: [80.28, 13.05] },
      severity: SEVERITY_LEVELS.MEDIUM,
      confidence: 0.8,
      status: INCIDENT_STATUS.DETECTED,
      verificationStatus: "PENDING",
      lastSeenAt: new Date("2026-12-10T10:00:00Z"),
      sourceCount: 1
    });

    // Invalid startDate
    expect((await request(app).get("/api/v1/map/markers?startDate=invalid")).statusCode).toBe(400);
    expect((await request(app).get("/api/v1/map/heatmap?startDate=invalid")).statusCode).toBe(400);

    // Invalid endDate
    expect((await request(app).get("/api/v1/map/markers?endDate=invalid")).statusCode).toBe(400);
    expect((await request(app).get("/api/v1/map/heatmap?endDate=invalid")).statusCode).toBe(400);

    // Both dates invalid
    expect((await request(app).get("/api/v1/map/markers?startDate=foo&endDate=bar")).statusCode).toBe(400);
    expect((await request(app).get("/api/v1/map/heatmap?startDate=foo&endDate=bar")).statusCode).toBe(400);

    // startDate later than endDate
    const revMarkers = await request(app).get(
      "/api/v1/map/markers?startDate=2026-12-12T00:00:00Z&endDate=2026-12-01T00:00:00Z"
    );
    expect(revMarkers.statusCode).toBe(400);
    const revHeatmap = await request(app).get(
      "/api/v1/map/heatmap?startDate=2026-12-12T00:00:00Z&endDate=2026-12-01T00:00:00Z"
    );
    expect(revHeatmap.statusCode).toBe(400);

    // Valid date range
    const validMarkers = await request(app).get(
      "/api/v1/map/markers?startDate=2026-12-09T00:00:00Z&endDate=2026-12-11T00:00:00Z"
    );
    expect(validMarkers.statusCode).toBe(200);
    expect(validMarkers.body.data.markerCount).toBe(1);

    const validHeatmap = await request(app).get(
      "/api/v1/map/heatmap?startDate=2026-12-09T00:00:00Z&endDate=2026-12-11T00:00:00Z"
    );
    expect(validHeatmap.statusCode).toBe(200);
    expect(validHeatmap.body.data.pointCount).toBe(1);

    // No date filters supplied
    expect((await request(app).get("/api/v1/map/markers")).body.data.markerCount).toBe(1);
    expect((await request(app).get("/api/v1/map/heatmap")).body.data.pointCount).toBe(1);
  });

  // 15. Restoring DUPLICATE -> PENDING (with & without incidentId, and clustering failure)
  it("associates restored DUPLICATE -> PENDING reports properly and recalculates sourceCount", async () => {
    // A. DUPLICATE -> PENDING with incidentId: null, matching an existing incident
    const existingInc = await Incident.create({
      hazardType: HAZARD_TYPES.OIL_SPILL,
      centroid: { type: "Point", coordinates: [80.2824, 13.05] },
      severity: SEVERITY_LEVELS.MEDIUM,
      confidence: 0.75,
      status: INCIDENT_STATUS.DETECTED,
      verificationStatus: "PENDING",
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
      sourceCount: 1
    });
    const rOrig = await Report.create({
      userId: citizen1._id,
      description: "Oil slick near Marina lighthouse",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2824, 13.05] },
      status: REPORT_STATUS.PENDING,
      incidentId: existingInc._id
    });
    existingInc.reportIds.push(rOrig._id);
    await existingInc.save();

    const rUnlinkedDupMatch = await Report.create({
      userId: citizen2._id,
      description: "Oil slick near Marina lighthouse shore",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2825, 13.0501] },
      status: REPORT_STATUS.DUPLICATE,
      duplicateStatus: "CONFIRMED",
      isDuplicateCandidate: true,
      incidentId: null
    });

    const restoreMatchRes = await request(app)
      .patch(`/api/v1/reports/${rUnlinkedDupMatch._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: REPORT_STATUS.PENDING });
    expect(restoreMatchRes.statusCode).toBe(200);

    const updatedMatch = await Report.findById(rUnlinkedDupMatch._id);
    expect(updatedMatch.incidentId.toString()).toBe(existingInc._id.toString());
    expect(updatedMatch.duplicateStatus).toBe("NONE");
    expect(updatedMatch.isDuplicateCandidate).toBe(false);
    const reloadedExisting = await Incident.findById(existingInc._id);
    expect(reloadedExisting.sourceCount).toBe(2);

    // B. DUPLICATE -> PENDING with incidentId: null, requiring a new incident
    const rUnlinkedDupNew = await Report.create({
      userId: citizen2._id,
      description: "Dead fish washed up on distant Ennore beach",
      hazardType: HAZARD_TYPES.DEAD_MARINE_LIFE,
      location: { type: "Point", coordinates: [80.3252, 13.2115] },
      status: REPORT_STATUS.DUPLICATE,
      duplicateStatus: "CONFIRMED",
      isDuplicateCandidate: true,
      incidentId: null
    });

    const restoreNewRes = await request(app)
      .patch(`/api/v1/reports/${rUnlinkedDupNew._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: REPORT_STATUS.PENDING });
    expect(restoreNewRes.statusCode).toBe(200);

    const updatedNew = await Report.findById(rUnlinkedDupNew._id);
    expect(updatedNew.incidentId).not.toBeNull();
    expect(updatedNew.incidentId.toString()).not.toBe(existingInc._id.toString());

    // C. DUPLICATE -> PENDING with an existing incidentId recalculates sourceCount
    const rLinkedDup = await Report.create({
      userId: adminUser._id,
      description: "Another oil slick report near lighthouse",
      hazardType: HAZARD_TYPES.OIL_SPILL,
      location: { type: "Point", coordinates: [80.2826, 13.0502] },
      status: REPORT_STATUS.DUPLICATE,
      duplicateStatus: "CONFIRMED",
      isDuplicateCandidate: true,
      incidentId: existingInc._id
    });
    await Incident.updateOne({ _id: existingInc._id }, { $addToSet: { reportIds: rLinkedDup._id } });

    const restoreLinkedRes = await request(app)
      .patch(`/api/v1/reports/${rLinkedDup._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: REPORT_STATUS.PENDING });
    expect(restoreLinkedRes.statusCode).toBe(200);
    const incAfterLinkedRestore = await Incident.findById(existingInc._id);
    expect(incAfterLinkedRestore.sourceCount).toBe(3);

    // D. Clustering failure during unlinked DUPLICATE -> PENDING records lastProcessingError & returns 500
    const incidentService = require("../src/services/incidentService");
    jest.spyOn(incidentService, "clusterReportToIncident").mockRejectedValueOnce(new Error("Simulated restore cluster error"));
    const rFailRestore = await Report.create({
      userId: citizen1._id,
      description: "Storm waves over seawall",
      hazardType: HAZARD_TYPES.CYCLONE_STORM,
      location: { type: "Point", coordinates: [80.19, 12.62] },
      status: REPORT_STATUS.DUPLICATE,
      duplicateStatus: "CONFIRMED",
      isDuplicateCandidate: true,
      incidentId: null
    });
    const failRestoreRes = await request(app)
      .patch(`/api/v1/reports/${rFailRestore._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: REPORT_STATUS.PENDING });
    expect(failRestoreRes.statusCode).toBe(500);
    const failedDoc = await Report.findById(rFailRestore._id);
    expect(failedDoc.lastProcessingError).toContain("Simulated restore cluster error");
  });

  // 16. Incident query enum & date range validation
  it("validates hazardType, severity, status, and date range on GET /api/v1/incidents", async () => {
    expect((await request(app).get("/api/v1/incidents?hazardType=INVALID_TYPE")).statusCode).toBe(400);
    expect((await request(app).get("/api/v1/incidents?severity=SUPER_HIGH")).statusCode).toBe(400);
    expect((await request(app).get("/api/v1/incidents?status=UNKNOWN_STATUS")).statusCode).toBe(400);
    expect(
      (
        await request(app).get(
          "/api/v1/incidents?startDate=2026-12-12T00:00:00Z&endDate=2026-12-01T00:00:00Z"
        )
      ).statusCode
    ).toBe(400);

    const validRes = await request(app).get(
      `/api/v1/incidents?hazardType=${HAZARD_TYPES.OIL_SPILL}&severity=${SEVERITY_LEVELS.MEDIUM}`
    );
    expect(validRes.statusCode).toBe(200);
  });
});
