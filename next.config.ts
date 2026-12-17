import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Loaded with Node's require at runtime instead of being bundled:
  // pdf-parse resolves pdf.js files dynamically, and the embedding model's
  // ONNX runtime ships native binaries.
  serverExternalPackages: ["pdf-parse", "@huggingface/transformers", "onnxruntime-node", "sharp"],

  // transformers.js loads the ONNX runtime in a way the file tracer cannot see,
  // so include it explicitly for the API routes that embed text.
  outputFileTracingIncludes: {
    "/api/{chat,upload,documents}": [
      "node_modules/onnxruntime-node/package.json",
      "node_modules/onnxruntime-node/dist/**",
      "node_modules/onnxruntime-node/lib/**",
      // Only the two CPU runtime files for linux/x64 (what Vercel runs). Not the whole
      // folder: it can also hold optional CUDA libraries far bigger than the 250 MB limit.
      "node_modules/onnxruntime-node/bin/napi-v*/linux/x64/libonnxruntime.so.1",
      "node_modules/onnxruntime-node/bin/napi-v*/linux/x64/onnxruntime_binding.node",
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
