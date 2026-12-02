// Upstream logs can include the complete DAV response. Keep CI output to case names.
const logger = { getSubLogger: () => logger, debug() {}, error() {}, warn() {} };
export default logger;
