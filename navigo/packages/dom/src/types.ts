import type { ElementHandle, Frame, Page } from "playwright";
import type {
  ObservedElement,
  ObservationBounds,
  ScrollState,
} from "@repo/shared";
import type { ElementTargetRegistry } from "./registry.js";

export interface ElementIdentity {
  tag: string;
  role: string | null;
  accessibleName: string | null;
  type: string | null;
  href: string | null;
  name: string | null;
  contentEditable: boolean;
}

export interface ElementTarget {
  index: number;
  frame: Frame;
  frameId: string;
  handle: ElementHandle<Element>;
  identity: ElementIdentity;
}

/**
 * Internal, non-serializable registry for one observation. It is attached to
 * the observation object but never included in LLM messages, events or results.
 */
export interface ExtractedDOM {
  title: string;
  url?: string | null;
  elements: ObservedElement[];
  pageText?: string;
  scroll?: ScrollState;
  snapshotId?: string;
  truncated?: boolean;
  omittedElementCount?: number;
  frameCount?: number;
  frameErrors?: number;
  registry?: ElementTargetRegistry;
}

export interface ExtractDomOptions {
  bounds?: Partial<ObservationBounds>;
  /** Hard cap on candidates collected from one frame. */
  maxCandidatesPerFrame?: number;
  /** Hard cap on candidates collected across all frames. */
  maxTotalCandidates?: number;
  /** Optional page object used to register the snapshot's owner. */
  page?: Page;
}

export interface FrameExtraction {
  title: string;
  frameUrl: string;
  elements: ObservedElement[];
  textLines: string[];
  scroll: ScrollState;
}
