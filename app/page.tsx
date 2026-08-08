import type { Metadata } from "next";
import MonkeAwake from "./monke-awake";

export const metadata: Metadata = {
  title: "Monke / Wake — ResMed breath morphology workbench",
  description: "Find awake-like breathing transitions in ResMed EDF data and inspect the PAP-visible signals that preceded them.",
};

export default function Home() { return <MonkeAwake />; }
