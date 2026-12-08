import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Mail libraries open raw sockets and load optional modules at runtime.
  // Bundling them breaks those lookups; Node's own require does not.
  serverExternalPackages: ["nodemailer", "imapflow", "mailparser"],
};

export default nextConfig;
