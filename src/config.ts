import project from "../package.json" with { type: "json" };

export const inheritedModel = { MODEL_PROVIDER: process.env.MODEL_PROVIDER, MODEL_NAME: process.env.MODEL_NAME };

try {
  process.loadEnvFile();
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
    console.error("Could not load .env. Using the inherited environment.");
  }
}

export const projectName = project.name;
export const userAgent = project.name + "/" + project.version;
