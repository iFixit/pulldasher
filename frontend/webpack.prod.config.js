import dev from "./webpack.dev.config.js";
dev.mode = "production";
dev.devtool = "source-map";
// webpack's default budget is 244 KiB, which the legacy v1 board has been
// well over for years (main.js is ~675 KiB: React 17, Chakra UI v1 and
// framer-motion), so the warning fired on every build and said nothing.
// v1 is frozen behind /v1 and not worth code-splitting; this budget sits
// just above today's size so the warning means "v1 grew", not "v1 exists".
dev.performance = {
   hints: "warning",
   maxAssetSize: 800 * 1024,
   maxEntrypointSize: 800 * 1024,
};
export default dev;
