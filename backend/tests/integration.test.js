// Force isolated test environment and separate test database BEFORE loading app/env
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://localhost:27017/oceanshield_test";
process.env.JWT_SECRET = "test_jwt_secret_key_for_oceanshield_integration_tests_32chars";
process.env.JWT_REFRESH_SECRET = "test_refresh_secret_key_for_oceanshield_integration_tests_32";
process.env.ALLOW_DEMO_SEED = "true";
process.env.RATE_LIMIT_MAX = "1000";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.REPORT_RATE_LIMIT_MAX = "1000";

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const request = require("supertest");
const axios = require("axios");

const app = require("../src/app");
const { ensureGeospatialIndexes } = require("../src/config/db");
const User = require("../src/models/userModel");
const Report = require("../src/models/reportModel");
const Incident = require("../src/models/incidentModel");
const AuditLog = require("../src/models/auditLogModel");
const { processReportPipeline, recoverStuckProcessingReports } = require("../src/jobs/aiProcessingJob");
const { computeTfidfCosineSimilarity } = require("../src/utils/duplicateDetector");
const { calculateConfidence } = require("../src/utils/confidenceCalculator");
const { calculateSeverity } = require("../src/utils/severityCalculator");
const seedDatabase = require("../src/utils/seedData");
const { uploadDir } = require("../src/middleware/uploadMiddleware");
const {
  HAZARD_TYPES,
  REPORT_STATUS,
  INCIDENT_STATUS,
  SEVERITY_LEVELS
} = require("../src/config/constants");

// Minimal valid 1x1 PNG binary buffer
const VALID_PNG_BUFFER = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea73581840000000049454e44ae426082",
  "hex"
);

describe("OceanShield Full Backend Integration Suite (MongoDB Test DB)", () => {
  const createdUploadFiles = [];

  beforeAll(async () => {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      AuditLog.deleteMany({})
    ]);
    await ensureGeospatialIndexes();
  });

  afterAll(async () => {
    // Clean up any test-created files in uploads/
    for (const fname of createdUploadFiles) {
      const fpath = path.join(uploadDir, path.basename(fname));
      if (fs.existsSync(fpath)) fs.unlinkSync(fpath);
    }
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      AuditLog.deleteMany({})
    ]);
    await mongoose.connection.close();
  });

  // ==========================================
  // 1. Auth, Refresh Token Rotation, Reuse Detection & Logout
  // ==========================================
  describe("Authentication, Refresh Token Rotation & Logout Revocation", () => {
    let citizenTokens;
    let rotatedTokens;

    it("registers a citizen and prevents role escalation via body", async () => {
      const res = await request(app).post("/api/v1/auth/register").send({
        name: "Test Citizen",
        email: "citizen.int@example.com",
        password: "Password@123",
        role: "ADMIN" // Attempted privilege escalation must be ignored
      });

      expect(res.statusCode).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.role).toBe("CITIZEN");
      expect(res.body.data.tokens).toHaveProperty("accessToken");
      expect(res.body.data.tokens).toHaveProperty("refreshToken");
      citizenTokens = res.body.data.tokens;
    });

    it("rejects duplicate email registration with 409", async () => {
      const res = await request(app).post("/api/v1/auth/register").send({
        name: "Duplicate",
        email: "citizen.int@example.com",
        password: "Password@123"
      });
      expect(res.statusCode).toBe(409);
    });

    it("rejects invalid login password with 401", async () => {
      const res = await request(app).post("/api/v1/auth/login").send({
        email: "citizen.int@example.com",
        password: "WrongPassword"
      });
      expect(res.statusCode).toBe(401);
    });

    it("rotates refresh token and detects reuse of already-rotated token", async () => {
      const refreshRes = await request(app).post("/api/v1/auth/refresh").send({
        refreshToken: citizenTokens.refreshToken
      });
      expect(refreshRes.statusCode).toBe(200);
      rotatedTokens = refreshRes.body.data.tokens;
      expect(rotatedTokens.refreshToken).not.toBe(citizenTokens.refreshToken);

      // Replaying the old refresh token triggers reuse detection and invalidates the family
      const reuseRes = await request(app).post("/api/v1/auth/refresh").send({
        refreshToken: citizenTokens.refreshToken
      });
      expect(reuseRes.statusCode).toBe(401);
      expect(reuseRes.body.message).toMatch(/reuse|revocation/i);

      // The rotated token from the compromised family is now also invalidated
      const compromisedRes = await request(app).post("/api/v1/auth/refresh").send({
        refreshToken: rotatedTokens.refreshToken
      });
      expect(compromisedRes.statusCode).toBe(401);
    });

    it("revokes refresh token on logout", async () => {
      const loginRes = await request(app).post("/api/v1/auth/login").send({
        email: "citizen.int@example.com",
        password: "Password@123"
      });
      expect(loginRes.statusCode).toBe(200);
      const { accessToken, refreshToken } = loginRes.body.data.tokens;

      const logoutRes = await request(app)
        .post("/api/v1/auth/logout")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ refreshToken });
      expect(logoutRes.statusCode).toBe(200);

      const postLogoutRefresh = await request(app)
        .post("/api/v1/auth/refresh")
        .send({ refreshToken });
      expect(postLogoutRefresh.statusCode).toBe(401);
    });
  });

  // ==========================================
  // 2. Geospatial Indexes, File Upload & Orphan Cleanup
  // ==========================================
  describe("Report Creation, GPS Validation, File Signature & Cleanup", () => {
    let citizenToken;
    let secondCitizenToken;
    let uploadedReportId;

    beforeAll(async () => {
      const login1 = await request(app).post("/api/v1/auth/login").send({
        email: "citizen.int@example.com",
        password: "Password@123"
      });
      citizenToken = login1.body.data.tokens.accessToken;

      const reg2 = await request(app).post("/api/v1/auth/register").send({
        name: "Second Citizen",
        email: "citizen2.int@example.com",
        password: "Password@123"
      });
      secondCitizenToken = reg2.body.data.tokens.accessToken;
    });

    it("verifies 2dsphere indexes exist on Report and Incident collections", async () => {
      const reportIndexes = await Report.collection.indexes();
      const incidentIndexes = await Incident.collection.indexes();

      expect(reportIndexes.some((idx) => idx.key && idx.key.location === "2dsphere")).toBe(true);
      expect(incidentIndexes.some((idx) => idx.key && idx.key.centroid === "2dsphere")).toBe(true);
    });

    it("rejects spoofed PNG file (magic-byte signature mismatch) and leaves no orphan file", async () => {
      const beforeFiles = new Set(fs.readdirSync(uploadDir));
      const res = await request(app)
        .post("/api/v1/reports")
        .set("Authorization", `Bearer ${citizenToken}`)
        .field("description", "Oil slick near harbour")
        .field("hazardType", HAZARD_TYPES.OIL_SPILL)
        .field("latitude", "13.05")
        .field("longitude", "80.2824")
        .attach("media", Buffer.from("not actually a png executable"), {
          filename: "fake.png",
          contentType: "image/png"
        });

      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(/signature mismatch/i);

      const afterFiles = fs.readdirSync(uploadDir);
      expect(afterFiles.length).toBe(beforeFiles.size);
    });

    it("cleans up valid uploaded image when GPS validation fails", async () => {
      const beforeFiles = new Set(fs.readdirSync(uploadDir));
      const res = await request(app)
        .post("/api/v1/reports")
        .set("Authorization", `Bearer ${citizenToken}`)
        .field("description", "Valid description for invalid GPS test")
        .field("hazardType", HAZARD_TYPES.OIL_SPILL)
        .field("latitude", "999") // invalid
        .field("longitude", "80.2824")
        .attach("media", VALID_PNG_BUFFER, {
          filename: "valid.png",
          contentType: "image/png"
        });

      expect(res.statusCode).toBe(400);
      const afterFiles = fs.readdirSync(uploadDir);
      expect(afterFiles.length).toBe(beforeFiles.size);
    });

    it("creates a report with valid PNG & GeoJSON [lng, lat] and enforces ownership", async () => {
      const res = await request(app)
        .post("/api/v1/reports")
        .set("Authorization", `Bearer ${citizenToken}`)
        .field("description", "Thick black oil sheen near Marina Beach breakwater")
        .field("hazardType", HAZARD_TYPES.OIL_SPILL)
        .field("latitude", "13.0500")
        .field("longitude", "80.2824")
        .attach("media", VALID_PNG_BUFFER, {
          filename: "spill.png",
          contentType: "image/png"
        });

      expect(res.statusCode).toBe(201);
      uploadedReportId = res.body.data.reportId;

      const saved = await Report.findById(uploadedReportId);
      expect(saved).not.toBeNull();
      expect(saved.location.coordinates).toEqual([80.2824, 13.05]);
      expect(saved.media).toHaveLength(1);
      createdUploadFiles.push(saved.media[0].filename);

      // Second citizen cannot edit first citizen's report
      const unauthPatch = await request(app)
        .patch(`/api/v1/reports/${uploadedReportId}`)
        .set("Authorization", `Bearer ${secondCitizenToken}`)
        .send({ description: "Tampered description" });
      expect(unauthPatch.statusCode).toBe(403);

      // Public report fetch masks reporter email
      const pubGet = await request(app).get(`/api/v1/reports/${uploadedReportId}`);
      expect(pubGet.statusCode).toBe(200);
      expect(pubGet.body.data.report.userId.email).toBeUndefined();
    });
  });

  // ==========================================
  // 3. End-to-End Report -> AI -> Duplicate -> Incident -> Admin Workflow
  // ==========================================
  describe("End-to-End Pipeline, Duplicate Detection, Confidence, Severity & Admin Summary", () => {
    let adminToken;
    let citizen1;
    let citizen2;
    let primaryIncidentId;

    beforeAll(async () => {
      const adminUser = await User.create({
        name: "Integration Admin",
        email: "admin.int@oceanshield.gov",
        passwordHash: "AdminPass@123",
        role: "ADMIN"
      });
      const adminLogin = await request(app).post("/api/v1/auth/login").send({
        email: "admin.int@oceanshield.gov",
        password: "AdminPass@123"
      });
      adminToken = adminLogin.body.data.tokens.accessToken;

      citizen1 = await User.findOne({ email: "citizen.int@example.com" });
      citizen2 = await User.findOne({ email: "citizen2.int@example.com" });
    });

    it("computes TF-IDF cosine similarity and renormalized confidence without image penalty", () => {
      const simSame = computeTfidfCosineSimilarity(
        "Black oil slick floating near Marina Beach lighthouse",
        "Black oil slick floating near Marina Beach breakwater",
        ["Plastic bottles washed onto Ennore shore"]
      );
      const simDiff = computeTfidfCosineSimilarity(
        "Black oil slick floating near Marina Beach lighthouse",
        "Plastic bottles and fishing nets washed onto Ennore shore",
        ["High tidal flooding on coastal road"]
      );
      expect(simSame).toBeGreaterThan(simDiff);

      const textOnlyConf = calculateConfidence({
        text: 0.9,
        image: null, // missing image must NOT zero-penalize
        categoryAgreement: 1.0,
        spatialAgreement: 0.7,
        temporalAgreement: 0.7,
        sourceEvidence: 0.6,
        duplicateRisk: 0
      });
      expect(textOnlyConf.confidence).toBeGreaterThan(0.7);
      expect(textOnlyConf.explanation).toContain("image(not_provided_renormalized)");

      // Severity does not depend solely on confidence
      const lowHazardHighConf = calculateSeverity({
        hazardType: HAZARD_TYPES.PLASTIC_POLLUTION,
        confidence: 0.99,
        sourceCount: 1
      });
      const highHazardMulti = calculateSeverity({
        hazardType: HAZARD_TYPES.CYCLONE_STORM,
        confidence: 0.75,
        sourceCount: 4,
        spatialSpreadMeters: 1500
      });
      expect(lowHazardHighConf).toBe(SEVERITY_LEVELS.LOW);
      expect([SEVERITY_LEVELS.HIGH, SEVERITY_LEVELS.CRITICAL]).toContain(highHazardMulti);
    });

    it("processes report -> creates incident -> detects duplicate without inflating sourceCount", async () => {
      // Clear previous test reports/incidents for deterministic count checks
      await Report.deleteMany({});
      await Incident.deleteMany({});

      const r1 = await Report.create({
        userId: citizen1._id,
        description: "Heavy black crude oil slick drifting near Marina Beach lighthouse",
        hazardType: HAZARD_TYPES.OIL_SPILL,
        location: { type: "Point", coordinates: [80.2824, 13.05] },
        status: REPORT_STATUS.PROCESSING
      });

      const res1 = await processReportPipeline(r1._id);
      expect(res1.incident).toBeDefined();
      primaryIncidentId = res1.incident._id;
      expect(res1.incident.status).toBe(INCIDENT_STATUS.DETECTED);
      expect(res1.incident.verificationStatus).toBe("PENDING");
      expect(res1.incident.sourceCount).toBe(1);

      // Duplicate report (very similar text, same location & hazard)
      const rDup = await Report.create({
        userId: citizen2._id,
        description: "Heavy black crude oil slick drifting near Marina Beach lighthouse shore",
        hazardType: HAZARD_TYPES.OIL_SPILL,
        location: { type: "Point", coordinates: [80.2825, 13.0501] },
        status: REPORT_STATUS.PROCESSING
      });

      const resDup = await processReportPipeline(rDup._id);
      expect(resDup.report.isDuplicateCandidate).toBe(true);
      expect(resDup.incident._id.toString()).toBe(primaryIncidentId.toString());
      // Duplicate must NOT inflate sourceCount
      expect(resDup.incident.sourceCount).toBe(1);

      // Independent corroborating report (different wording, nearby)
      const rIndep = await Report.create({
        userId: citizen2._id,
        description: "Strong diesel odour and tarballs staining fishing boats at harbour mouth",
        hazardType: HAZARD_TYPES.OIL_SPILL,
        location: { type: "Point", coordinates: [80.2850, 13.0540] },
        status: REPORT_STATUS.PROCESSING
      });

      const resIndep = await processReportPipeline(rIndep._id);
      expect(resIndep.report.isDuplicateCandidate).toBe(false);
      expect(resIndep.incident._id.toString()).toBe(primaryIncidentId.toString());
      expect(resIndep.incident.sourceCount).toBe(2);
    });

    it("exposes admin awaiting-review count, enforces status policy, and updates heatmap/markers", async () => {
      const summaryBefore = await request(app)
        .get("/api/v1/admin/summary")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(summaryBefore.statusCode).toBe(200);
      expect(summaryBefore.body.data.incidentsAwaitingReview).toBe(1);
      expect(summaryBefore.body.data.label).toBe("Incidents (1)");

      // Cannot verify and resolve in the same step
      const badTransition = await request(app)
        .patch(`/api/v1/incidents/${primaryIncidentId}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ verificationStatus: "VERIFIED", status: INCIDENT_STATUS.RESOLVED });
      expect(badTransition.statusCode).toBe(400);

      // Verify incident + override severity
      const verifyRes = await request(app)
        .patch(`/api/v1/incidents/${primaryIncidentId}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          verificationStatus: "VERIFIED",
          severity: SEVERITY_LEVELS.CRITICAL,
          verificationNotes: "Confirmed by patrol"
        });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.body.data.incident.status).toBe(INCIDENT_STATUS.UNDER_REVIEW);
      expect(verifyRes.body.data.incident.severity).toBe(SEVERITY_LEVELS.CRITICAL);
      expect(verifyRes.body.data.incident.severityOverriddenByAdmin).toBe(true);

      // Awaiting review count is now 0
      const summaryAfter = await request(app)
        .get("/api/v1/admin/summary")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(summaryAfter.body.data.incidentsAwaitingReview).toBe(0);

      // Heatmap and Markers return the active incident
      const heatmapRes = await request(app).get("/api/v1/map/heatmap?hazardType=OIL_SPILL");
      expect(heatmapRes.statusCode).toBe(200);
      expect(heatmapRes.body.data.pointCount).toBe(1);

      const markersRes = await request(app).get("/api/v1/map/markers?severity=CRITICAL");
      expect(markersRes.statusCode).toBe(200);
      expect(markersRes.body.data.markerCount).toBe(1);
      expect(markersRes.body.data.markers[0].latitude).toBeDefined();

      // Resolve as separate action
      const resolveRes = await request(app)
        .patch(`/api/v1/incidents/${primaryIncidentId}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: INCIDENT_STATUS.RESOLVED });
      expect(resolveRes.statusCode).toBe(200);
      expect(resolveRes.body.data.incident.status).toBe(INCIDENT_STATUS.RESOLVED);
    });

    it("recovers reports stuck in PROCESSING state", async () => {
      const stuck = await Report.create({
        userId: citizen1._id,
        description: "Stuck report awaiting pipeline recovery near Ennore port",
        hazardType: HAZARD_TYPES.SHIP_INCIDENT,
        location: { type: "Point", coordinates: [80.3252, 13.2115] },
        status: REPORT_STATUS.PROCESSING,
        updatedAt: new Date(Date.now() - 10 * 60 * 1000)
      });
      // Force old updatedAt for test
      await Report.updateOne(
        { _id: stuck._id },
        { $set: { updatedAt: new Date(Date.now() - 10 * 60 * 1000) } },
        { timestamps: false }
      );

      const recovered = await recoverStuckProcessingReports(5);
      expect(recovered.map((id) => id.toString())).toContain(stuck._id.toString());

      const updated = await Report.findById(stuck._id);
      expect(updated.status).toBe(REPORT_STATUS.PENDING);
      expect(updated.incidentId).not.toBeNull();
    });

    it("runs synthetic Chennai seed idempotently without deleting real users", async () => {
      const firstSeed = await seedDatabase({ manageConnection: false });
      expect(firstSeed.skipped).toBe(false);
      expect(firstSeed.reportsCount).toBe(8);
      expect(firstSeed.incidentsCount).toBe(4);

      const secondSeed = await seedDatabase({ manageConnection: false });
      expect(secondSeed.skipped).toBe(true);

      // Real integration citizen still exists
      const realCitizen = await User.findOne({ email: "citizen.int@example.com" });
      expect(realCitizen).not.toBeNull();
    });
  });
});
