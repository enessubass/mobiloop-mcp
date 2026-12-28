import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const docs = path.join(root, "docs");
const canonical = "https://enessubass.github.io/mobiloop-mcp/";
const packageJson = JSON.parse(read(path.join(root, "package.json")));
const serverJson = JSON.parse(read(path.join(root, "server.json")));
const html = read(path.join(docs, "index.html"));
const robots = read(path.join(docs, "robots.txt"));
const sitemap = read(path.join(docs, "sitemap.xml"));
const errors = [];

for (const snippet of [
  `<link rel="canonical" href="${canonical}" />`,
  '<meta name="robots" content="index,follow" />',
  '<meta name="google-site-verification" content="-kPXRyq-yXkauco2OAZTJJC-h0NQyPbk_E23D2VzMlc" />',
  "application/ld+json",
  'property="og:image"',
  'name="twitter:card"'
]) {
  if (!html.includes(snippet)) errors.push(`docs/index.html is missing ${snippet}`);
}

const jsonLd = html.match(/<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/);
if (!jsonLd) {
  errors.push("docs/index.html is missing JSON-LD");
} else {
  try {
    JSON.parse(jsonLd[1]);
  } catch (error) {
    errors.push(`docs/index.html contains invalid JSON-LD: ${String(error)}`);
  }
}

if (!sitemap.includes(`<loc>${canonical}</loc>`)) {
  errors.push("docs/sitemap.xml is missing the canonical URL");
}
if (!robots.includes(`Sitemap: ${canonical}sitemap.xml`)) {
  errors.push("docs/robots.txt does not reference the sitemap");
}
for (const asset of ["mobiloop-run-console.png", "mobiloop-mark.svg"]) {
  if (!fs.existsSync(path.join(docs, "assets", asset))) {
    errors.push(`docs/assets/${asset} is missing`);
  }
}
if (!html.includes('src="assets/mobiloop-run-console.png"')) {
  errors.push("docs/index.html does not reference the MobiLoop run console image");
}
if (!html.includes('href="assets/mobiloop-mark.svg"')) {
  errors.push("docs/index.html does not reference the MobiLoop logo asset");
}
if (serverJson.version !== packageJson.version) {
  errors.push("server.json version does not match package.json");
}
const ociPackage = serverJson.packages?.find((pkg) => pkg.registryType === "oci");
if (ociPackage?.identifier !== `ghcr.io/enessubass/mobiloop-mcp:${packageJson.version}`) {
  errors.push("server.json OCI image identifier does not match package.json");
}
const npmPackage = serverJson.packages?.find((pkg) => pkg.registryType === "npm");
if (
  npmPackage &&
  (npmPackage.identifier !== packageJson.name || npmPackage.version !== packageJson.version)
) {
  errors.push("server.json npm package metadata does not match package.json");
}
if (!html.includes(`"softwareVersion": "${packageJson.version}"`)) {
  errors.push("docs/index.html JSON-LD does not match package.json version");
}

if (errors.length > 0) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Static documentation site metadata is valid.\n");
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}
