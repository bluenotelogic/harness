// Source-tree stand-in. The installer copies ../../shared/hook-core.mjs to this path, so an installed
// plugin holds the real file; this re-export only lets the adapter run from the source tree (tests).
export * from "../../shared/hook-core.mjs";
