/**
 * Serializable observation contracts shared by the DOM, browser and agent
 * packages. These types deliberately contain no Playwright or DOM runtime
 * objects; internal target registries live in `@repo/dom` and are never
 * serialized into LLM messages or public events.
 */

export interface ObservedElementOption {
  label: string;
  value: string;
  selected: boolean;
  disabled?: boolean;
}

export interface ObservedElement {
  index: number;
  tag: string;
  role?: string;
  text?: string;
  accessibleName?: string;
  /** Legacy Phase 1 field kept for backwards compatibility. */
  ariaLabel?: string;
  type?: string;
  placeholder?: string;
  name?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
  readOnly?: boolean;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
  inViewport?: boolean;
  frameId?: string;
  options?: ObservedElementOption[];
}

export interface ScrollState {
  x: number;
  y: number;
  viewportWidth: number;
  viewportHeight: number;
  documentWidth: number;
  documentHeight: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
}

export interface ObservationBounds {
  /** Maximum interactive elements presented to the model. */
  maxElements: number;
  /** Maximum characters of extracted page text. */
  maxPageTextChars: number;
  /** Maximum characters per ordinary element text/name field. */
  maxElementTextChars: number;
  /** Maximum options extracted from a native select. */
  maxSelectOptions: number;
}

export const DEFAULT_OBSERVATION_BOUNDS: Readonly<ObservationBounds> = {
  maxElements: 200,
  maxPageTextChars: 12_000,
  maxElementTextChars: 300,
  maxSelectOptions: 50,
};

export interface ObservationSummary {
  title: string;
  url: string | null;
  elementCount: number;
  truncated: boolean;
  pageTextLength?: number;
  frameCount?: number;
}
