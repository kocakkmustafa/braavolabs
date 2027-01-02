import type { MetadataRoute } from "next";

const SITE_URL = "https://www.braavolabs.com";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/api/",
          "/dashboard",
          "/dashboard/",
          "/settings",
          "/settings/",
          "/billing",
          "/billing/",
          "/companies/",
          "/login",
          "/register",
          "/reset-password",
          "/auth/",
          "/onboarding",
          "/approvals",
          "/ordered-reviews",
          "/chats",
          "/drafts",
          "/runs/",
          "/pipelines/",
          "/integrations/",
          "/webhooks",
          "/ab-tests",
          "/analytics",
          "/errors",
          "/risks",
          "/companies",
          "/connections",
        ],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
