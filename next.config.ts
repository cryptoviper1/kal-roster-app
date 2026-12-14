import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.googleusercontent.com',
      },
    ],
  },
  async rewrites() {
    return [
      {
        source: '/briefing',
        destination: '/briefing/index.html',
      },
      {
        source: '/briefing/',
        destination: '/briefing/index.html',
      },
    ];
  },
};

export default nextConfig;
