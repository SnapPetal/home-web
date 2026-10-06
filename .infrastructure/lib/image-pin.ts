import * as fs from "fs";

/**
 * Read the image reference from the first `FROM` instruction.
 * Dependabot's docker ecosystem updates that line. CDK uses the same
 * string at synth time so a merged pin is what the deploy path ships.
 */
export function readPinnedImage(dockerfilePath: string): string {
  const text = fs.readFileSync(dockerfilePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const match = /^FROM\s+(\S+)/i.exec(trimmed);
    if (!match?.[1]) {
      throw new Error(
        `First instruction in ${dockerfilePath} is not FROM: ${trimmed}`,
      );
    }
    return match[1];
  }
  throw new Error(`No FROM image in ${dockerfilePath}`);
}
