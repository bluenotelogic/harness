// Source-tree stand-in. The installer copies ../../shared/resolve-bash.mjs to this path, so an
// installed plugin holds the real file; this re-export only lets the adapter run from the source tree.
export * from "../../shared/resolve-bash.mjs";
