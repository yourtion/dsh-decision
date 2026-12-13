import { build } from "esbuild";

// The dsh web shell supplies React and materializes this factory when the bundle is active.
await build({
  entryPoints: ["src/client.tsx"],
  outfile: "lib/client.js",
  platform: "browser",
  format: "cjs",
  bundle: true,
  external: ["react", "react/jsx-runtime"],
  banner: {
    js: 'window.__ModuleLoader__.load({id:"@techs/dsh-decision",factory:require=>{const module={exports:{}},exports=module.exports;',
  },
  footer: { js: "return module.exports;}});" },
});
