// Identifica el despliegue para el service worker. Va en process.env porque este
// archivo se evalúa en varios procesos del mismo build.
process.env.KREDI_BUILD ||= process.env.VERCEL_GIT_COMMIT_SHA || Date.now().toString(36);

/** Lista los archivos de la app que el service worker guarda para abrir sin conexión. */
class ListaArchivosOffline {
  apply(compiler) {
    const { Compilation, sources } = compiler.webpack;
    compiler.hooks.thisCompilation.tap("ListaArchivosOffline", (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: "ListaArchivosOffline", stage: Compilation.PROCESS_ASSETS_STAGE_REPORT },
        () => {
          const archivos = compilation
            .getAssets()
            .map((a) => a.name)
            .filter((n) => /^static\/(chunks|css|media)\//.test(n) && !n.endsWith(".map"))
            .map((n) => `/_next/${n}`);
          compilation.emitAsset(
            "static/offline-assets.json",
            new sources.RawSource(JSON.stringify(archivos))
          );
        }
      );
    });
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  env: { KREDI_BUILD: process.env.KREDI_BUILD },
  webpack: (config, { isServer, dev }) => {
    if (!isServer && !dev) config.plugins.push(new ListaArchivosOffline());
    return config;
  },
  experimental: {
    optimizePackageImports: [
      "firebase/app",
      "firebase/auth",
      "firebase/firestore",
      "firebase/storage",
      "firebase/messaging",
    ],
  },
};

const withBundleAnalyzer = require("@next/bundle-analyzer")({
  enabled: process.env.ANALYZE === "true",
});

module.exports = withBundleAnalyzer(nextConfig);
