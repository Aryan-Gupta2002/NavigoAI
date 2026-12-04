import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import {
  checkUrlAllowed,
  createNetworkPolicy,
  DEFAULT_NETWORK_POLICY,
  getNetworkPolicy,
  installNetworkPolicy,
  type NetworkPolicy,
} from "./network-policy.js";

export interface BrowserSessionOptions {
  /** Visible Chromium is the normal CLI default. */
  headless?: boolean;
  /** Defaults to the restrictive policy. Tests may inject a scoped allowlist. */
  networkPolicy?: NetworkPolicy;
  /** Blocking service workers prevents them bypassing context routes. */
  serviceWorkers?: "allow" | "block";
}

/**
 * Convenience owner for a Chromium browser, context and page. The reusable
 * agent never launches or closes this session; callers own its lifecycle.
 */
export class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private readonly pages = new Set<Page>();
  private closed = false;

  constructor(private readonly options: BrowserSessionOptions = {}) {}

  async start(): Promise<void> {
    this.closed = false;

    try {
      this.browser = await chromium.launch({
        headless: this.options.headless ?? false,
      });

      this.context = await this.browser.newContext({
        serviceWorkers: this.options.serviceWorkers ?? "block",
      });

      installNetworkPolicy(
        this.context,
        this.options.networkPolicy ?? DEFAULT_NETWORK_POLICY,
      );

      this.context.on("page", (page) => {
        this.pages.add(page);
        page.on("close", () => {
          this.pages.delete(page);
        });
      });

      this.page = await this.context.newPage();
      this.pages.add(this.page);
      this.page.on("close", () => {
        if (this.page) {
          this.pages.delete(this.page);
        }
      });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  getPage(): Page {
    if (!this.page) {
      throw new Error("Browser session has not been started");
    }
    return this.page;
  }

  getContext(): BrowserContext {
    if (!this.context) {
      throw new Error("Browser session has not been started");
    }
    return this.context;
  }

  getBrowser(): Browser {
    if (!this.browser) {
      throw new Error("Browser session has not been started");
    }
    return this.browser;
  }

  /** Existing pages in the caller-owned context, including popups. */
  getPages(): Page[] {
    return [...this.pages];
  }

  /** Popups are tracked but never silently made the active page. */
  getActivePage(): Page {
    return this.getPage();
  }

  async navigate(url: string): Promise<void> {
    const page = this.getPage();
    const policy = getNetworkPolicy(page);
    if (policy) {
      const result = await checkUrlAllowed(url, policy);
      if (!result.allowed) {
        throw new Error(
          `Navigation blocked by network policy (${result.reason ?? "not allowed"}).`,
        );
      }
    }
    await page.goto(url, { waitUntil: "domcontentloaded" });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    const context = this.context;
    const browser = this.browser;

    this.context = null;
    this.browser = null;
    this.page = null;
    this.pages.clear();

    if (context) {
      try {
        await context.close();
      } catch {
        // Already closed or the browser crashed.
      }
    }

    if (browser) {
      try {
        await browser.close();
      } catch {
        // Already closed.
      }
    }
  }
}

/** Factory used by deterministic tests and the future backend. */
export function createTestNetworkPolicy(
  allowHosts: string[] = [],
): NetworkPolicy {
  return createNetworkPolicy({
    allowLoopback: true,
    allowHosts,
  });
}
