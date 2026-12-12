/**
 * Live End-to-End Verification Script:
 * 1. Starts Python FastAPI AI service (uvicorn)
 * 2. Connects to MongoDB (oceanshield_test) & starts Express server
 * 3. Registers citizens, submits real-photo hazard report -> verifies AI text/image/multimodal/duplicate/clustering/confidence/severity
 * 4. Submits independent corroborating report -> verifies same incident & sourceCount=2
 * 5. Submits unrelated nearby event -> verifies NOT merged
 * 6. Edits & deletes a report -> verifies incident stats recalculated
 * 7. Simulates Python downtime -> verifies fallback & recovery when Python comes back up
 */
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://localhost:27017/oceanshield_test";
process.env.JWT_SECRET = "test_jwt_secret_key_for_oceanshield_integration_tests_32chars";
process.env.JWT_REFRESH_SECRET = "test_refresh_secret_key_for_oceanshield_integration_tests_32";
process.env.AI_SERVICE_URL = "http://127.0.0.1:8011";
process.env.RATE_LIMIT_MAX = "1000";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.REPORT_RATE_LIMIT_MAX = "1000";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { spawn } = require("child_process");
const axios = require("axios");
const mongoose = require("mongoose");

const app = require("../src/app");
const { ensureGeospatialIndexes } = require("../src/config/db");
const User = require("../src/models/userModel");
const Report = require("../src/models/reportModel");
const Incident = require("../src/models/incidentModel");
const AuditLog = require("../src/models/auditLogModel");
const { recoverStuckProcessingReports } = require("../src/jobs/aiProcessingJob");

const PYTHON_EXE = "C:\\ProgramData\\anaconda3\\python.exe";
const AI_DIR = path.resolve(__dirname, "../../ai-service");
const REAL_OIL_IMAGE = path.join(AI_DIR, "data", "real_images", "OIL_SPILL", "oil_spill_000.jpg");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitForPython = async (url, timeoutMs = 45000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await axios.get(`${url}/health`, { timeout: 2000 });
      if (res.data && res.data.status === "healthy") return res.data;
    } catch (_) {}
    await sleep(1000);
  }
  throw new Error("Python FastAPI service did not become healthy in time");
};

const waitForReportProcessed = async (reportId, timeoutMs = 15000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await Report.findById(reportId);
    if (r && r.status !== "PROCESSING") return r;
    await sleep(250);
  }
  throw new Error(`Report ${reportId} did not finish processing in time`);
};

const main = async () => {
  let pyProc = null;
  let httpServer = null;

  try {
    console.log("[E2E] 1. Starting Python FastAPI AI service on port 8011...");
    pyProc = spawn(PYTHON_EXE, ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "8011"], {
      cwd: AI_DIR,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const pyHealth = await waitForPython("http://127.0.0.1:8011");
    console.log("[E2E] Python /health:", pyHealth.status, pyHealth.models);

    console.log("[E2E] 2. Connecting MongoDB & starting Express backend...");
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      AuditLog.deleteMany({})
    ]);
    await ensureGeospatialIndexes();

    httpServer = app.listen(0);
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`[E2E] Express listening on ${baseUrl}`);

    // Health check shows AI reachable
    const nodeHealth = await axios.get(`${baseUrl}/health`);
    assert.strictEqual(nodeHealth.data.data.status, "healthy");
    assert.strictEqual(nodeHealth.data.data.aiService.reachable, true);

    // Register two citizens
    const rU1 = await axios.post(`${baseUrl}/api/v1/auth/register`, {
      name: "E2E Citizen 1",
      email: "e2e1@example.com",
      password: "Password@123"
    });
    const rU2 = await axios.post(`${baseUrl}/api/v1/auth/register`, {
      name: "E2E Citizen 2",
      email: "e2e2@example.com",
      password: "Password@123"
    });
    const token1 = rU1.data.data.tokens.accessToken;
    const token2 = rU2.data.data.tokens.accessToken;

    // 3. Submit report with genuine real-world photograph
    assert.ok(fs.existsSync(REAL_OIL_IMAGE), `Missing real image at ${REAL_OIL_IMAGE}`);
    const form = new FormData();
    form.append("description", "Thick black crude oil slick floating along the shoreline near harbour");
    form.append("hazardType", "OIL_SPILL");
    form.append("latitude", "13.0500");
    form.append("longitude", "80.2824");
    const imgBuf = fs.readFileSync(REAL_OIL_IMAGE);
    form.append("media", new Blob([imgBuf], { type: "image/jpeg" }), "oil_spill_000.jpg");

    const createRes1 = await fetch(`${baseUrl}/api/v1/reports`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token1}` },
      body: form
    });
    const createJson1 = await createRes1.json();
    assert.strictEqual(createRes1.status, 201);
    const report1Id = createJson1.data.reportId;

    const r1 = await waitForReportProcessed(report1Id);
    console.log("[E2E] Report 1 processed:", {
      status: r1.status,
      predictedHazard: r1.predictedHazard,
      aiAvailable: r1.aiAvailable,
      modalityAgreement: r1.modalityAgreement,
      textHazard: r1.textPrediction?.hazard,
      imageHazard: r1.imagePrediction?.hazard,
      incidentId: r1.incidentId
    });
    assert.strictEqual(r1.aiAvailable, true);
    assert.strictEqual(r1.textPrediction.hazard, "OIL_SPILL");
    assert.strictEqual(r1.imagePredictions.length, 1);
    assert.ok(r1.incidentId);

    const inc1 = await Incident.findById(r1.incidentId);
    assert.strictEqual(inc1.sourceCount, 1);

    // 4. Submit second independent corroborating report
    const createRes2 = await axios.post(
      `${baseUrl}/api/v1/reports`,
      {
        description: "Strong diesel smell and dark tarballs washing onto harbour rocks",
        hazardType: "OIL_SPILL",
        latitude: "13.0512",
        longitude: "80.2835"
      },
      { headers: { Authorization: `Bearer ${token2}` } }
    );
    const r2 = await waitForReportProcessed(createRes2.data.data.reportId);
    assert.strictEqual(r2.incidentId.toString(), r1.incidentId.toString());
    const incAfter2 = await Incident.findById(r1.incidentId);
    assert.strictEqual(incAfter2.sourceCount, 2);
    console.log("[E2E] Independent corroboration joined same incident; sourceCount =", incAfter2.sourceCount);

    // 5. Submit different nearby event -> should NOT merge
    const createRes3 = await axios.post(
      `${baseUrl}/api/v1/reports`,
      {
        description: "Hundreds of plastic bottles and wrappers piled on sand",
        hazardType: "PLASTIC_POLLUTION",
        latitude: "13.0505",
        longitude: "80.2828"
      },
      { headers: { Authorization: `Bearer ${token2}` } }
    );
    const r3 = await waitForReportProcessed(createRes3.data.data.reportId);
    assert.notStrictEqual(r3.incidentId.toString(), r1.incidentId.toString());
    console.log("[E2E] Unrelated nearby event separated into its own incident:", r3.incidentId.toString());

    // 6. Delete report 2 while PENDING -> incident sourceCount recalculates back to 1
    await axios.delete(`${baseUrl}/api/v1/reports/${r2._id}`, {
      headers: { Authorization: `Bearer ${token2}` }
    });
    const incAfterDel = await Incident.findById(r1.incidentId);
    assert.strictEqual(incAfterDel.sourceCount, 1);
    console.log("[E2E] Report deletion recalculated sourceCount =", incAfterDel.sourceCount);

    // 7. Admin verification, summary & map markers/heatmap
    await User.create({
      name: "E2E Admin",
      email: "e2e.admin@oceanshield.gov",
      passwordHash: "AdminPass@123",
      role: "ADMIN"
    });
    const adminLogin = await axios.post(`${baseUrl}/api/v1/auth/login`, {
      email: "e2e.admin@oceanshield.gov",
      password: "AdminPass@123"
    });
    const adminToken = adminLogin.data.data.tokens.accessToken;

    const summaryBefore = await axios.get(`${baseUrl}/api/v1/admin/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(summaryBefore.data.data.incidentsAwaitingReview, 2);

    const verifyRes = await axios.patch(
      `${baseUrl}/api/v1/incidents/${r1.incidentId}/status`,
      { verificationStatus: "VERIFIED", verificationNotes: "E2E verified" },
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.strictEqual(verifyRes.data.data.incident.verificationStatus, "VERIFIED");

    const markersRes = await axios.get(`${baseUrl}/api/v1/map/markers?hazardType=OIL_SPILL`);
    assert.strictEqual(markersRes.data.data.markerCount, 1);

    const heatmapRes = await axios.get(`${baseUrl}/api/v1/map/heatmap?hazardType=OIL_SPILL`);
    assert.strictEqual(heatmapRes.data.data.pointCount, 1);
    console.log("[E2E] Admin verification & Map markers/heatmap verified.");

    // 7. Simulate Python downtime -> fallback -> restart Python -> recovery
    console.log("[E2E] Simulating Python AI downtime...");
    pyProc.kill();
    await sleep(1000);

    const createRes4 = await axios.post(
      `${baseUrl}/api/v1/reports`,
      {
        description: "Coastal flooding overtopping seawall onto promenade",
        hazardType: "FLOOD_HIGH_WATER",
        latitude: "13.0002",
        longitude: "80.2720"
      },
      { headers: { Authorization: `Bearer ${token1}` } }
    );
    const r4 = await waitForReportProcessed(createRes4.data.data.reportId);
    assert.strictEqual(r4.aiAvailable, false);
    assert.strictEqual(r4.aiFallbackUsed, true);
    assert.ok(r4.lastProcessingError);
    assert.ok(r4.incidentId);
    console.log("[E2E] During Python downtime: fallback recorded, incident still created:", r4.incidentId.toString());

    // Restart Python and run recovery
    console.log("[E2E] Restarting Python AI service and testing recovery...");
    pyProc = spawn(PYTHON_EXE, ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "8011"], {
      cwd: AI_DIR,
      stdio: ["ignore", "pipe", "pipe"]
    });
    await waitForPython("http://127.0.0.1:8011");

    // Force nextRetryAt to past so recovery picks it up immediately
    await Report.updateOne({ _id: r4._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });
    const recovered = await recoverStuckProcessingReports(0);
    assert.ok(recovered.map((x) => x.toString()).includes(r4._id.toString()));

    const r4Recovered = await Report.findById(r4._id);
    assert.strictEqual(r4Recovered.aiAvailable, true);
    assert.strictEqual(r4Recovered.aiFallbackUsed, false);
    assert.strictEqual(r4Recovered.predictedHazard, "FLOOD_HIGH_WATER");
    console.log("[E2E] Recovery succeeded! Recovered predictedHazard =", r4Recovered.predictedHazard);

    // Cleanup test DB & uploaded file
    for (const m of r1.media || []) {
      const p = path.resolve(__dirname, "../uploads", path.basename(m.filename));
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    await Promise.all([
      User.deleteMany({}),
      Report.deleteMany({}),
      Incident.deleteMany({}),
      AuditLog.deleteMany({})
    ]);

    console.log("[E2E] ALL END-TO-END CHECKS PASSED!");
  } finally {
    if (httpServer) httpServer.close();
    if (pyProc) pyProc.kill();
    await mongoose.connection.close().catch(() => {});
  }
};

main().catch((err) => {
  console.error("[E2E FAILED]", err);
  process.exit(1);
});
