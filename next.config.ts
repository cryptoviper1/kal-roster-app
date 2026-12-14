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
  async headers() {
    return [
      {
        source: '/briefing/assets/:path*.mjs',
        headers: [
          {
            key: 'Content-Type',
            value: 'text/javascript; charset=utf-8',
          },
        ],
      },
    ];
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
