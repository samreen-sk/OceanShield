const axios = require("axios");
const fs = require("fs");
const path = require("path");
const env = require("../config/env");

// Configurable client with timeout to prevent blocking Node event loop
const aiClient = axios.create({
  baseURL: env.AI_SERVICE_URL,
  timeout: 10000,
  headers: {
    "Content-Type": "application/json"
  }
});

/**
 * Check Python AI service health & model readiness.
 */
const checkAiHealth = async () => {
  try {
    const response = await aiClient.get("/health", { timeout: 3000 });
    return {
      reachable: true,
      ...response.data
    };
  } catch (error) {
    return {
      reachable: false,
      status: "unavailable",
      error: error.message
    };
  }
};

/**
 * Encode local image files into base64 payloads so Node and Python do not need a shared filesystem.
 * @param {Array<{filename: string, url?: string, filePath: string}>} imageItems
 * @returns {Array<{filename: string, url: string|null, contentBase64: string}>}
 */
const encodeImagesForTransfer = (imageItems = []) => {
  const encoded = [];
  for (const item of imageItems) {
    if (item.filePath && fs.existsSync(item.filePath)) {
      const buf = fs.readFileSync(item.filePath);
      encoded.push({
        filename: item.filename || path.basename(item.filePath),
        url: item.url || null,
        contentBase64: buf.toString("base64")
      });
    } else if (item.url) {
      encoded.push({
        filename: item.filename || "remote_image",
        url: item.url,
        contentBase64: null
      });
    }
  }
  return encoded;
};

/**
 * Call Python AI service to classify report text (TF-IDF + Logistic Regression).
 * Never fabricates predictions if the AI service is unavailable.
 */
const classifyText = async (text) => {
  try {
    const response = await aiClient.post("/predict/text", { text });
    if (response.data && response.data.success && response.data.prediction) {
      return {
        ...response.data.prediction,
        modelVersion: response.data.modelVersion || null,
        isFallback: false,
        error: null
      };
    }
    throw new Error("Unexpected payload structure from AI microservice");
  } catch (error) {
    console.warn(`[AI Service Warning] Text classification unavailable: ${error.message}`);
    return {
      hazard: null,
      confidence: null,
      probabilities: {},
      modelVersion: null,
      isFallback: true,
      error: error.message
    };
  }
};

/**
 * Call Python AI service to classify one or more images via base64/URL transfer.
 */
const classifyImage = async (imageUrl = null, imagePath = null, imageBase64 = null) => {
  try {
    let payload = { imageUrl, imagePath, imageBase64 };
    if (!imageBase64 && imagePath && fs.existsSync(imagePath)) {
      payload.imageBase64 = fs.readFileSync(imagePath).toString("base64");
      payload.imagePath = null;
    }
    const response = await aiClient.post("/predict/image", payload);
    if (response.data && response.data.success && response.data.prediction) {
      return {
        ...response.data.prediction,
        modelVersion: response.data.modelVersion || null,
        isFallback: false,
        error: null
      };
    }
    throw new Error("Unexpected payload structure from AI microservice");
  } catch (error) {
    console.warn(`[AI Service Warning] Image classification unavailable: ${error.message}`);
    return {
      hazard: null,
      confidence: null,
      isUnknown: false,
      probabilities: {},
      modelVersion: null,
      isFallback: true,
      error: error.message
    };
  }
};

/**
 * Multimodal hazard prediction combining text and all uploaded images.
 * Uses base64 transfer so Node and Python do not rely on shared disk paths.
 *
 * @param {string} text Report text
 * @param {Array<{filename: string, url?: string, filePath?: string, contentBase64?: string}>|string|null} imagesOrUrl
 * @param {string|null} [legacyImagePath] Optional legacy 3rd arg for backward compatibility
 * @returns {Promise<object>} Consolidated prediction
 */
const getMultimodalPrediction = async (text, imagesOrUrl = [], legacyImagePath = null) => {
  let imagesPayload = [];

  if (Array.isArray(imagesOrUrl)) {
    const withPaths = imagesOrUrl.filter((i) => i && (i.filePath || i.url || i.contentBase64));
    const preEncoded = withPaths.filter((i) => i.contentBase64);
    const toEncode = withPaths.filter((i) => !i.contentBase64);
    imagesPayload = [...preEncoded, ...encodeImagesForTransfer(toEncode)];
  } else if (typeof imagesOrUrl === "string" || legacyImagePath) {
    imagesPayload = encodeImagesForTransfer([
      {
        filename: legacyImagePath ? path.basename(legacyImagePath) : "image",
        url: typeof imagesOrUrl === "string" ? imagesOrUrl : null,
        filePath: legacyImagePath
      }
    ]);
  }

  try {
    const response = await aiClient.post("/predict/multimodal", {
      text,
      images: imagesPayload
    });

    if (response.data && response.data.success && response.data.prediction) {
      const pred = response.data.prediction;
      return {
        hazard: pred.hazard || null,
        confidence: pred.confidence ?? null,
        fusionConfidence: pred.fusionConfidence ?? pred.confidence ?? null,
        finalPrediction: pred.finalPrediction || {
          hazard: pred.hazard || null,
          confidence: pred.confidence ?? null,
          source: pred.modalityAgreement || "MULTIMODAL"
        },
        textPrediction: pred.textPrediction || null,
        imagePrediction: pred.imagePrediction || null,
        imagePredictions: Array.isArray(pred.imagePredictions) ? pred.imagePredictions : [],
        modalityAgreement: pred.modalityAgreement || "TEXT_ONLY",
        requiresHumanReview: Boolean(pred.requiresHumanReview),
        modelVersion: pred.modelVersion || response.data.modelVersion || {},
        aiAvailable: Boolean(pred.aiAvailable !== false),
        isFallback: false,
        error: null
      };
    }
    throw new Error("Unexpected multimodal payload from AI microservice");
  } catch (multimodalError) {
    // Fallback to individual endpoints if multimodal endpoint is partially unavailable
    const textPred = await classifyText(text);
    const imagePredictions = [];

    for (const img of imagesPayload) {
      const res = await classifyImage(img.url, null, img.contentBase64);
      imagePredictions.push({
        filename: img.filename,
        url: img.url || null,
        ...res
      });
    }

    const validImgs = imagePredictions.filter(
      (p) => !p.isFallback && p.hazard && !p.isUnknown && typeof p.confidence === "number"
    );
    const bestImg = validImgs.sort((a, b) => b.confidence - a.confidence)[0] || null;

    const textOk = Boolean(textPred && !textPred.isFallback && textPred.hazard);
    const imgOk = Boolean(bestImg);

    let chosenHazard = null;
    let combinedConfidence = null;
    let modalityAgreement = "UNAVAILABLE";
    let requiresHumanReview = false;

    if (textOk && imgOk) {
      if (textPred.hazard === bestImg.hazard) {
        modalityAgreement = "AGREE";
        chosenHazard = textPred.hazard;
        combinedConfidence = Math.min(
          0.99,
          textPred.confidence * 0.55 + bestImg.confidence * 0.45 + 0.05
        );
      } else {
        modalityAgreement = "DISAGREE";
        requiresHumanReview = true;
        if (bestImg.confidence >= textPred.confidence + 0.15) {
          chosenHazard = bestImg.hazard;
          combinedConfidence = Math.max(0.15, bestImg.confidence * 0.75);
        } else {
          chosenHazard = textPred.hazard;
          combinedConfidence = Math.max(0.15, textPred.confidence * 0.75);
        }
      }
    } else if (textOk) {
      modalityAgreement = "TEXT_ONLY";
      chosenHazard = textPred.hazard;
      combinedConfidence = textPred.confidence;
    } else if (imgOk) {
      modalityAgreement = "IMAGE_ONLY";
      chosenHazard = bestImg.hazard;
      combinedConfidence = bestImg.confidence;
    }

    const aiAvailable = textOk || imgOk;
    const errorMsg = aiAvailable ? null : multimodalError.message || textPred.error || "AI service unavailable";

    return {
      hazard: chosenHazard,
      confidence: combinedConfidence !== null ? parseFloat(combinedConfidence.toFixed(4)) : null,
      fusionConfidence: combinedConfidence !== null ? parseFloat(combinedConfidence.toFixed(4)) : null,
      finalPrediction: {
        hazard: chosenHazard,
        confidence: combinedConfidence !== null ? parseFloat(combinedConfidence.toFixed(4)) : null,
        source: modalityAgreement
      },
      textPrediction: textPred,
      imagePrediction: bestImg || imagePredictions[0] || null,
      imagePredictions,
      modalityAgreement,
      requiresHumanReview,
      modelVersion: {
        text: textPred.modelVersion || null,
        image: bestImg?.modelVersion || null,
        fusion: "node-fallback-v1"
      },
      aiAvailable,
      isFallback: !aiAvailable,
      error: errorMsg
    };
  }
};

module.exports = {
  checkAiHealth,
  classifyText,
  classifyImage,
  getMultimodalPrediction,
  encodeImagesForTransfer
};
