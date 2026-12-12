const mongoose = require("mongoose");
const env = require("./env");

/**
 * Verify and synchronize 2dsphere geospatial indexes on Report and Incident models.
 */
const ensureGeospatialIndexes = async () => {
  try {
    const Report = require("../models/reportModel");
    const Incident = require("../models/incidentModel");
    await Promise.all([Report.createIndexes(), Incident.createIndexes()]);
    return true;
  } catch (error) {
    console.warn(`[Database Warning] Index synchronization skipped or failed: ${error.message}`);
    return false;
  }
};

let intentionalDisconnect = false;

/**
 * Connect to MongoDB with sensible timeouts and retry configuration.
 */
const connectDB = async () => {
  intentionalDisconnect = false;
  try {
    const conn = await mongoose.connect(env.MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
      autoIndex: !env.isProduction
    });

    console.log(`[Database] MongoDB Connected: ${conn.connection.host}/${conn.connection.name}`);

    const indexesOk = await ensureGeospatialIndexes();
    if (!indexesOk) {
      console.error("[Database Error] Required 2dsphere geospatial indexes could not be verified.");
    }

    mongoose.connection.on("error", (err) => {
      console.error(`[Database Error] MongoDB connection error: ${err.message}`);
    });

    mongoose.connection.on("disconnected", () => {
      if (intentionalDisconnect) {
        console.log("[Database] MongoDB disconnected during intentional shutdown.");
      } else {
        console.warn("[Database Warning] MongoDB disconnected unexpectedly.");
      }
    });

    return conn;
  } catch (error) {
    console.error(`[Database Error] Initial MongoDB connection failed: ${error.message}`);
    if (env.isProduction) {
      process.exit(1);
    }
    return null;
  }
};

/**
 * Gracefully close the database connection.
 */
const disconnectDB = async () => {
  intentionalDisconnect = true;
  try {
    await mongoose.connection.close();
    console.log("[Database] MongoDB connection closed peacefully.");
  } catch (error) {
    console.error(`[Database Error] Error during MongoDB disconnection: ${error.message}`);
  }
};

module.exports = {
  connectDB,
  disconnectDB,
  ensureGeospatialIndexes
};
