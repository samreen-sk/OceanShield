
const mongoose = require("mongoose");
const env = require("../config/env");

const Incident = require("../models/incidentModel");
const { triggerIncidentAlert } = require("../services/notificationService");

const createTestHighIncident = async () => {
    try {
        // Connect to your MongoDB database
        await mongoose.connect(env.MONGO_URI);

        console.log("MongoDB connected!");

        // Create a test HIGH severity incident
        const incident = await Incident.create({
            hazardType: "OIL_SPILL",

            centroid: {
                type: "Point",
                coordinates: [80.2824, 13.0475]
            },

            severity: "HIGH",
            confidence: 0.90,

            reportIds: [],

            status: "DETECTED",

            sourceCount: 3,
            socialEvidenceCount: 1,

            verificationStatus: "PENDING"
        });

        console.log("Test incident created:", incident._id);

        // Call your actual notification service
        const notification = await triggerIncidentAlert(incident);

        if (notification) {
            console.log("Notification created successfully!");
            console.log("Incident ID:", incident._id);
            console.log("Notification ID:", notification._id);
        } else {
            console.log("Notification was not created.");
        }

    } catch (error) {
        console.error("Error:", error.message);
    } finally {
        await mongoose.disconnect();
    }
};

createTestHighIncident();
