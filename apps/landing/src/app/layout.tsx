import type { Metadata } from "next";
import { Archivo, Literata, DM_Mono } from "next/font/google";
import "./globals.css";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import SiteBackground from "@/components/SiteBackground";
import SmoothScroll from "@/components/scroll/SmoothScroll";
import Analytics from "@/components/analytics/Analytics";
import {
  CF_BEACON_SRC,
  cfBeaconConfig,
  resolveCfBeaconToken,
  resolveMeasurementId,
} from "@lumibase/analytics-consent";

const archivo = Archivo({ subsets: ["latin"], variable: "--font-sans" });
const literata = Literata({ subsets: ["latin"], variable: "--font-serif" });
const dmMono = DM_Mono({
  subsets: ["latin"],
  weight: ["300", "400", "500"],
  variable: "--font-mono",
});

const TITLE = "LumiBase — The Content Operating System";
const DESCRIPTION =
  "LumiBase is a Content Operating System: declare your content's desired state, let governed AI agents reconcile it continuously, and keep human veto. Edge-native, AI-native, open source under Apache 2.0.";

export const metadata: Metadata = {
  metadataBase: new URL("https://lumibase.dev"),
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    "Content Operating System",
    "Content OS",
    "AI-native CMS",
    "headless CMS",
    "agent-operated content",
    "edge computing",
    "Cloudflare Workers",
    "open source",
  ],
  authors: [{ name: "LumiBase" }],
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "https://lumibase.dev",
    siteName: "LumiBase",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    site: "@khuephamminh",
    title: TITLE,
    description: DESCRIPTION,
  },
};

const organizationJsonLd = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "LumiBase",
  url: "https://lumibase.dev",
  description:
    "LumiBase is a Content Operating System — an edge-native, AI-native headless CMS where governed agents operate content against declarative SLOs while humans set intent, taste, and accountability.",
  sameAs: [
    "https://github.com/khuepm/lumibase",
    "https://twitter.com/khuephamminh",
  ],
  contactPoint: {
    "@type": "ContactPoint",
    contactType: "technical support",
    email: "contact@lumibase.dev",
    url: "https://github.com/khuepm/lumibase/issues",
  },
};

const webSiteJsonLd = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "LumiBase",
  url: "https://lumibase.dev",
  description:
    "The Content Operating System: declare intent, agents reconcile content, humans keep the veto.",
};

// Read at build time: `output: 'export'` inlines the value, so an unset
// NEXT_PUBLIC_GA_ID ships a bundle with no GA tag and no cookie banner.
const gaMeasurementId = resolveMeasurementId(process.env.NEXT_PUBLIC_GA_ID);

// Cloudflare Web Analytics (#1045): cookieless, so not consent-gated. Unset or
// invalid NEXT_PUBLIC_CF_BEACON_TOKEN ships no beacon.
const cfBeaconToken = resolveCfBeaconToken(process.env.NEXT_PUBLIC_CF_BEACON_TOKEN);

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`dark ${archivo.variable} ${literata.variable} ${dmMono.variable}`}
    >
      <head>
        <link rel="llms-txt" href="https://lumibase.dev/llms.txt" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(webSiteJsonLd) }}
        />
      </head>
      <body className={`${archivo.className} text-foreground antialiased`}>
        <SiteBackground />
        <SmoothScroll>
          <div className="relative z-[1]">
            <Header />
            <main id="main-content" className="min-h-screen">{children}</main>
            <Footer />
          </div>
        </SmoothScroll>
        {gaMeasurementId && <Analytics measurementId={gaMeasurementId} />}
        {cfBeaconToken && (
          <script defer src={CF_BEACON_SRC} data-cf-beacon={cfBeaconConfig(cfBeaconToken)} />
        )}
      </body>
    </html>
  );
}
