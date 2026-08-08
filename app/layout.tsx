import type { Metadata } from "next";
import "./globals.css";
import "./details.css";
import "./charts.css";
import "./longitudinal.css";

export const metadata: Metadata = {
  title: "Monke / Wake",
  description: "A local-first ResMed EDF workbench for awake-like breath morphology shifts and precursor backtracing.",
  icons: { icon: "/favicon.svg", shortcut: "/favicon.svg" },
  openGraph: { title: "Monke / Wake", description: "Why is monke awake? A ResMed breath morphology workbench.", images: ["/og.png"] },
  twitter: { card: "summary_large_image", images: ["/og.png"] },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
