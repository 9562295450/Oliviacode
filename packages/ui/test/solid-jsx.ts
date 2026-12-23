import { plugin } from "bun"

// Bun transpiles TSX against the tsconfig `jsxImportSource`, but `solid-js/jsx-runtime` has no runtime
// exports because Solid's compiler normally replaces JSX. Tests run without that compiler, so compile
// JSX against Solid's hyperscript runtime instead. Bun 1.4's classic transform emits a plain h() call
// with no automatic jsx helper import.
const transpiler = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: {
    compilerOptions: {
      jsx: "react",
      jsxFactory: "__solid_h__",
      jsxFragmentFactory: "__solid_h__.Fragment",
    },
  },
})

plugin({
  name: "solid-jsx-runtime",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents: `import __solid_h__ from "solid-js/h"\n${transpiler.transformSync(await Bun.file(args.path).text())}`,
      loader: "js",
    }))
  },
})
