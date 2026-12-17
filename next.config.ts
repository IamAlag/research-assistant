import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Loaded with Node's require at runtime instead of being bundled:
  // pdf-parse resolves pdf.js files dynamically, and the embedding model's
  // ONNX runtime ships native binaries.
  serverExternalPackages: ["pdf-parse", "@huggingface/transformers", "onnxruntime-node", "sharp"],

  // transformers.js loads the ONNX runtime in a way the file tracer cannot see,
  // so include it explicitly for the API routes that embed text.
  outputFileTracingIncludes: {
    "/api/**": [
      "node_modules/onnxruntime-node/package.json",
      "node_modules/onnxruntime-node/dist/**",
      "node_modules/onnxruntime-node/lib/**",
      // Vercel runs linux/x64; binaries for other platforms would push the function past 250 MB.
      "node_modules/onnxruntime-node/bin/napi-v*/linux/x64/**",
      "node_modules/onnxruntime-common/**",
    ],
  },

  // Vercel functions are limited to 250 MB. onnxruntime-node ships binaries for
  // every OS; Vercel runs linux/x64, so the others are left out of the bundle.
  outputFileTracingExcludes: {
    "/api/**": [
      "./node_modules/onnxruntime-web/**/*",
      "./node_modules/@img/sharp-darwin*/**/*",
      "./node_modules/@img/sharp-win32*/**/*",
    ],
  },

  // Allow browser access from the network host used by the dev server.
  allowedDevOrigins: ["192.168.56.1", "localhost"],
};

export default nextConfig;
