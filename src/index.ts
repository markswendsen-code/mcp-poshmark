#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, BrowserContext, Page } from "playwright";
import { z } from "zod";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Listing {
  id: string;
  title: string;
  brand: string;
  size: string;
  price: number;
  originalPrice?: number;
  description?: string;
  condition?: string;
  category?: string;
  seller?: string;
  images?: string[];
  url?: string;
  likes?: number;
  status?: string;
}

interface Offer {
  id: string;
  listingId: string;
  listingTitle: string;
  offerPrice: number;
  listingPrice: number;
  buyerUsername: string;
  status: string;
  expiresAt?: string;
}

// ─── Browser Manager ──────────────────────────────────────────────────────────

class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  async getPage(): Promise<Page> {
    if (!this.page || this.page.isClosed()) {
      await this.connect();
    }
    return this.page!;
  }

  private async connect(): Promise<void> {
    const cdpUrl = process.env.BROWSERBASE_CDP_URL;

    if (cdpUrl) {
      // Connect via Browserbase CDP
      this.browser = await chromium.connectOverCDP(cdpUrl);
      const contexts = this.browser.contexts();
      this.context = contexts.length > 0 ? contexts[0] : await this.browser.newContext();
    } else {
      // Fall back to local browser for development
      this.browser = await chromium.launch({
        headless: process.env.HEADLESS !== "false",
      });
      this.context = await this.browser.newContext({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        viewport: { width: 1280, height: 800 },
      });
    }

    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.context = null;
      this.page = null;
    }
  }
}

const browserManager = new BrowserManager();

// ─── Poshmark Helpers ─────────────────────────────────────────────────────────

async function ensureLoggedIn(page: Page): Promise<void> {
  const email = process.env.POSHMARK_EMAIL;
  const password = process.env.POSHMARK_PASSWORD;

  if (!email || !password) {
    throw new Error(
      "POSHMARK_EMAIL and POSHMARK_PASSWORD environment variables are required"
    );
  }

  // Check if already on poshmark and logged in
  const url = page.url();
  if (!url.includes("poshmark.com")) {
    await page.goto("https://poshmark.com", { waitUntil: "domcontentloaded" });
  }

  // Check for login indicator
  const isLoggedIn = await page
    .locator('[data-et-name="profile_dropdown"], .user-image, .header__user-actions--logged-in')
    .isVisible()
    .catch(() => false);

  if (!isLoggedIn) {
    await page.goto("https://poshmark.com/login", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1000);

    await page.fill('input[name="login_form[username_email]"], input[id*="email"], input[placeholder*="Email"]', email);
    await page.fill('input[name="login_form[password]"], input[type="password"]', password);
    await page.click('button[type="submit"], .btn--primary, button:has-text("Log In")');
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }
}

// ─── Tool Implementations ──────────────────────────────────────────────────────

async function searchListings(params: {
  query?: string;
  brand?: string;
  category?: string;
  size?: string;
  min_price?: number;
  max_price?: number;
  sort?: string;
  limit?: number;
}): Promise<Listing[]> {
  const page = await browserManager.getPage();

  // Build search URL
  const searchParams = new URLSearchParams();
  const queryParts: string[] = [];

  if (params.query) queryParts.push(params.query);
  if (params.brand) queryParts.push(params.brand);

  const query = queryParts.join(" ").trim() || "fashion";
  searchParams.set("query", query);

  if (params.size) searchParams.set("size[]", params.size);
  if (params.min_price) searchParams.set("price[min]", String(params.min_price));
  if (params.max_price) searchParams.set("price[max]", String(params.max_price));
  if (params.sort) searchParams.set("sort_by", params.sort);
  if (params.category) searchParams.set("category_v2", params.category);

  const searchUrl = `https://poshmark.com/search?${searchParams.toString()}&availability=available`;
  await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  // Wait for listings to load
  await page.waitForSelector('[data-et-name="listing_card"], .card--small, .tile', {
    timeout: 10000,
  }).catch(() => {});

  const limit = params.limit || 20;

  const listings = await page.evaluate((limit: number) => {
    const cards = document.querySelectorAll(
      '[data-et-name="listing_card"], .card--small, .tile'
    );
    const results: Array<{
      id: string; title: string; brand: string; size: string;
      price: number; url: string; images: string[]; status?: string;
    }> = [];

    const toProcess = Array.from(cards).slice(0, limit);

    for (const card of toProcess as Element[]) {
      const titleEl = card.querySelector(
        '.title, [data-et-name="listing_title"], .item__title, h3'
      );
      const priceEl = card.querySelector(
        '.price, [data-et-name="listing_price"], .item__price, .fw--bold'
      );
      const brandEl = card.querySelector(
        '.brand, [data-et-name="listing_brand"], .item__brand'
      );
      const sizeEl = card.querySelector('.size, [data-et-name="listing_size"], .item__size');
      const linkEl = card.querySelector("a[href]") as HTMLAnchorElement | null;
      const imgEl = card.querySelector("img") as HTMLImageElement | null;

      const title = titleEl?.textContent?.trim() || "";
      const priceText = priceEl?.textContent?.trim() || "0";
      const price = parseFloat(priceText.replace(/[^0-9.]/g, "")) || 0;
      const href = linkEl?.href || "";
      const idMatch = href.match(/\/listing\/([^/?]+)/);

      results.push({
        id: idMatch?.[1] || href,
        title,
        brand: brandEl?.textContent?.trim() || "",
        size: sizeEl?.textContent?.trim() || "",
        price,
        url: href,
        images: imgEl?.src ? [imgEl.src] : [],
      });
    }

    return results;
  }, limit);

  return listings.filter((l) => l.title || l.url);
}

async function getListingDetails(listingId: string): Promise<Listing> {
  const page = await browserManager.getPage();

  // Handle full URLs or just IDs
  const url = listingId.startsWith("http")
    ? listingId
    : `https://poshmark.com/listing/${listingId}`;

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  await page.waitForSelector('.listing-title, h1, [data-et-name="listing_title"]', {
    timeout: 10000,
  }).catch(() => {});

  const details = await page.evaluate(() => {
    const getText = (selector: string): string =>
      document.querySelector(selector)?.textContent?.trim() || "";

    const getAttr = (selector: string, attr: string): string =>
      (document.querySelector(selector) as HTMLElement)?.getAttribute(attr) || "";

    const titleEl = document.querySelector(
      'h1, .listing-title, [data-et-name="listing_title"], .title__condition'
    );
    const title = titleEl?.textContent?.trim() || "";

    const priceEls = document.querySelectorAll(
      '.price, [data-et-name="listing_price"], .fw--bold, .p--t--1'
    );
    let price = 0;
    let originalPrice = 0;
    for (const el of Array.from(priceEls)) {
      const text = el.textContent?.trim() || "";
      const num = parseFloat(text.replace(/[^0-9.]/g, ""));
      if (num > 0 && price === 0) price = num;
      else if (num > 0 && num > price) originalPrice = num;
    }

    const descEl = document.querySelector(
      '.description, [data-et-name="listing_description"], .listing__description'
    );
    const description = descEl?.textContent?.trim() || "";

    const brandEl = document.querySelector(
      '[data-et-name="listing_brand"], .brand, .listing__brand'
    );
    const brand = brandEl?.textContent?.trim() || "";

    const sizeEl = document.querySelector(
      '[data-et-name="listing_size"], .size, .listing__size'
    );
    const size = sizeEl?.textContent?.trim() || "";

    const conditionEl = document.querySelector(
      '[data-et-name="listing_condition"], .condition, .listing__condition'
    );
    const condition = conditionEl?.textContent?.trim() || "";

    const categoryEl = document.querySelector(
      '[data-et-name="listing_category"], .category, nav.breadcrumb'
    );
    const category = categoryEl?.textContent?.trim() || "";

    const sellerEl = document.querySelector(
      '[data-et-name="seller_username"], .seller-info__username, .listing__creator-name'
    );
    const seller = sellerEl?.textContent?.trim() || "";

    const images = Array.from(
      document.querySelectorAll(
        '.img-frame img, .listing__img img, [data-et-name="listing_image"] img'
      )
    )
      .map((img) => (img as HTMLImageElement).src)
      .filter((src) => src && !src.includes("data:"));

    const likesEl = document.querySelector(
      '[data-et-name="like_count"], .like-count, .social-action-bar__action--share'
    );
    const likes = parseInt(likesEl?.textContent?.trim() || "0") || 0;

    const currentUrl = window.location.href;
    const idMatch = currentUrl.match(/\/listing\/([^/?]+)/);

    return {
      id: idMatch?.[1] || currentUrl,
      title,
      brand,
      size,
      price,
      originalPrice: originalPrice || undefined,
      description,
      condition,
      category,
      seller,
      images,
      url: currentUrl,
      likes,
    };
  });

  return details;
}

async function getMyCloset(params: {
  username?: string;
  status?: string;
  limit?: number;
}): Promise<Listing[]> {
  const page = await browserManager.getPage();
  await ensureLoggedIn(page);

  let username = params.username;

  if (!username) {
    // Try to get username from the page
    await page.goto("https://poshmark.com", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1000);

    username = await page.evaluate(() => {
      const el = document.querySelector(
        '[data-et-name="profile_dropdown"] .username, .header__user-actions .username, [data-test="username"]'
      );
      return el?.textContent?.trim() || "";
    });

    if (!username) {
      // Try from profile link
      const profileLink = await page
        .locator('a[href*="/closet/"]')
        .first()
        .getAttribute("href")
        .catch(() => null);
      const match = profileLink?.match(/\/closet\/([^/?]+)/);
      username = match?.[1] || "";
    }
  }

  if (!username) {
    throw new Error("Could not determine username. Please provide username parameter.");
  }

  const closetUrl = `https://poshmark.com/closet/${username}`;
  await page.goto(closetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  await page.waitForSelector('[data-et-name="listing_card"], .card--small, .tile', {
    timeout: 10000,
  }).catch(() => {});

  const limit = params.limit || 50;

  const listings = await page.evaluate((limit: number) => {
    const cards = document.querySelectorAll(
      '[data-et-name="listing_card"], .card--small, .tile'
    );
    const results: Listing[] = [];

    const toProcess = Array.from(cards).slice(0, limit);

    for (const card of toProcess) {
      const titleEl = card.querySelector('.title, .item__title, h3');
      const priceEl = card.querySelector('.price, .item__price, .fw--bold');
      const linkEl = card.querySelector("a[href]") as HTMLAnchorElement | null;
      const imgEl = card.querySelector("img") as HTMLImageElement | null;
      const statusEl = card.querySelector('.sold-tag, .not-for-sale, .status');

      const title = titleEl?.textContent?.trim() || "";
      const priceText = priceEl?.textContent?.trim() || "0";
      const price = parseFloat(priceText.replace(/[^0-9.]/g, "")) || 0;
      const href = linkEl?.href || "";
      const idMatch = href.match(/\/listing\/([^/?]+)/);
      const status = statusEl?.textContent?.trim() || "available";

      results.push({
        id: idMatch?.[1] || href,
        title,
        brand: "",
        size: "",
        price,
        url: href,
        images: imgEl?.src ? [imgEl.src] : [],
        status,
      });
    }

    return results;
  }, limit);

  return listings.filter((l) => l.title || l.url);
}

async function createListing(params: {
  title: string;
  description: string;
  category: string;
  brand: string;
  size: string;
  condition: "NWT" | "NWOT" | "EUC" | "GUC" | "Fair" | "Poor";
  original_price: number;
  listing_price: number;
  color?: string;
  image_paths?: string[];
}): Promise<{ success: boolean; listing_id?: string; url?: string; message: string }> {
  const page = await browserManager.getPage();
  await ensureLoggedIn(page);

  await page.goto("https://poshmark.com/create-listing", {
    waitUntil: "domcontentloaded",
  });
  await page.waitForTimeout(2000);

  // Upload photos if provided
  if (params.image_paths && params.image_paths.length > 0) {
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.isVisible().catch(() => false)) {
      await fileInput.setInputFiles(params.image_paths);
      await page.waitForTimeout(2000);
    }
  }

  // Fill title
  const titleInput = page.locator(
    'input[placeholder*="Title"], input[name*="title"], textarea[placeholder*="Title"]'
  ).first();
  if (await titleInput.isVisible().catch(() => false)) {
    await titleInput.fill(params.title);
  }

  // Fill description
  const descInput = page.locator(
    'textarea[placeholder*="Describe"], textarea[name*="description"], textarea[placeholder*="description"]'
  ).first();
  if (await descInput.isVisible().catch(() => false)) {
    await descInput.fill(params.description);
  }

  // Select category - click and navigate the category picker
  const categoryBtn = page.locator('button:has-text("Category"), .category-selector, [data-et-name="category"]').first();
  if (await categoryBtn.isVisible().catch(() => false)) {
    await categoryBtn.click();
    await page.waitForTimeout(500);
    // Try to click matching category
    const catOption = page.locator(`[role="option"]:has-text("${params.category}"), li:has-text("${params.category}")`).first();
    if (await catOption.isVisible().catch(() => false)) {
      await catOption.click();
      await page.waitForTimeout(500);
    }
  }

  // Fill size
  const sizeSelect = page.locator('select[name*="size"], [data-et-name="size"]').first();
  if (await sizeSelect.isVisible().catch(() => false)) {
    await sizeSelect.selectOption({ label: params.size }).catch(async () => {
      await sizeSelect.selectOption({ value: params.size });
    });
  }

  // Fill brand
  const brandInput = page.locator('input[placeholder*="Brand"], input[name*="brand"]').first();
  if (await brandInput.isVisible().catch(() => false)) {
    await brandInput.fill(params.brand);
    await page.waitForTimeout(500);
    // Select from autocomplete if available
    const brandSuggestion = page.locator(`.autocomplete-item:has-text("${params.brand}"), [role="option"]:has-text("${params.brand}")`).first();
    if (await brandSuggestion.isVisible().catch(() => false)) {
      await brandSuggestion.click();
    } else {
      await page.keyboard.press("Enter");
    }
  }

  // Select condition
  const conditionMap: Record<string, string> = {
    NWT: "New with tags",
    NWOT: "New without tags",
    EUC: "Excellent condition",
    GUC: "Good condition",
    Fair: "Fair condition",
    Poor: "Poor condition",
  };
  const conditionText = conditionMap[params.condition] || params.condition;
  const conditionBtn = page.locator(`[data-et-name="condition"], button:has-text("Condition")`).first();
  if (await conditionBtn.isVisible().catch(() => false)) {
    await conditionBtn.click();
    await page.waitForTimeout(300);
    const condOption = page.locator(
      `[role="option"]:has-text("${conditionText}"), li:has-text("${conditionText}"), label:has-text("${conditionText}")`
    ).first();
    if (await condOption.isVisible().catch(() => false)) {
      await condOption.click();
    }
  }

  // Fill original price
  const origPriceInput = page.locator(
    'input[placeholder*="Original"], input[name*="original_price"], input[data-et-name*="original"]'
  ).first();
  if (await origPriceInput.isVisible().catch(() => false)) {
    await origPriceInput.fill(String(params.original_price));
  }

  // Fill listing price
  const listingPriceInput = page.locator(
    'input[placeholder*="Listing price"], input[name*="price"], input[data-et-name*="listing_price"]'
  ).first();
  if (await listingPriceInput.isVisible().catch(() => false)) {
    await listingPriceInput.fill(String(params.listing_price));
  }

  await page.waitForTimeout(1000);

  // Submit the listing
  const submitBtn = page.locator(
    'button:has-text("List This Item"), button[type="submit"], .btn--primary:has-text("List")'
  ).first();

  if (await submitBtn.isVisible().catch(() => false)) {
    await submitBtn.click();
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2000);

    const currentUrl = page.url();
    const idMatch = currentUrl.match(/\/listing\/([^/?]+)/);

    if (idMatch) {
      return {
        success: true,
        listing_id: idMatch[1],
        url: currentUrl,
        message: "Listing created successfully",
      };
    }

    return {
      success: true,
      url: currentUrl,
      message: "Listing submitted - check your closet for confirmation",
    };
  }

  return {
    success: false,
    message: "Could not find submit button - form may not be fully filled",
  };
}

async function getOffers(params: {
  type?: "received" | "sent" | "all";
  limit?: number;
}): Promise<Offer[]> {
  const page = await browserManager.getPage();
  await ensureLoggedIn(page);

  const type = params.type || "received";
  const limit = params.limit || 20;

  await page.goto("https://poshmark.com/offers", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  // Navigate to the right tab
  if (type === "sent") {
    const sentTab = page.locator('a:has-text("Sent"), button:has-text("Sent"), [data-et-name="sent_offers"]').first();
    if (await sentTab.isVisible().catch(() => false)) {
      await sentTab.click();
      await page.waitForTimeout(1500);
    }
  } else if (type === "received") {
    const receivedTab = page.locator('a:has-text("Received"), button:has-text("Received"), [data-et-name="received_offers"]').first();
    if (await receivedTab.isVisible().catch(() => false)) {
      await receivedTab.click();
      await page.waitForTimeout(1500);
    }
  }

  await page.waitForSelector('.offer-card, [data-et-name="offer_item"], .offer-item', {
    timeout: 8000,
  }).catch(() => {});

  const offers = await page.evaluate((limit: number) => {
    const cards = document.querySelectorAll(
      '.offer-card, [data-et-name="offer_item"], .offer-item, .card--offer'
    );
    const results: Offer[] = [];

    const toProcess = Array.from(cards).slice(0, limit);

    for (const card of toProcess) {
      const titleEl = card.querySelector('.title, .listing-title, h3, .offer__title');
      const offerPriceEl = card.querySelector('.offer-price, .price--offer, [data-et-name="offer_price"]');
      const listingPriceEl = card.querySelector('.listing-price, .price--original, .original-price');
      const buyerEl = card.querySelector('.buyer, .username, [data-et-name="buyer_username"]');
      const statusEl = card.querySelector('.status, .offer-status, [data-et-name="offer_status"]');
      const expiresEl = card.querySelector('.expires, .expiration, [data-et-name="offer_expiry"]');
      const linkEl = card.querySelector('a[href*="listing"]') as HTMLAnchorElement | null;

      const offerPriceText = offerPriceEl?.textContent?.trim() || "0";
      const listingPriceText = listingPriceEl?.textContent?.trim() || "0";

      const idMatch = linkEl?.href?.match(/\/listing\/([^/?]+)/);

      results.push({
        id: card.getAttribute("data-id") || idMatch?.[1] || String(results.length),
        listingId: idMatch?.[1] || "",
        listingTitle: titleEl?.textContent?.trim() || "",
        offerPrice: parseFloat(offerPriceText.replace(/[^0-9.]/g, "")) || 0,
        listingPrice: parseFloat(listingPriceText.replace(/[^0-9.]/g, "")) || 0,
        buyerUsername: buyerEl?.textContent?.trim() || "",
        status: statusEl?.textContent?.trim() || "pending",
        expiresAt: expiresEl?.textContent?.trim() || undefined,
      });
    }

    return results;
  }, limit);

  return offers;
}

async function acceptOffer(params: {
  offer_id: string;
  listing_id?: string;
}): Promise<{ success: boolean; message: string }> {
  const page = await browserManager.getPage();
  await ensureLoggedIn(page);

  // Navigate to offers page
  await page.goto("https://poshmark.com/offers", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  // Look for the offer card with matching id or listing_id
  const offerSelector = params.offer_id
    ? `[data-id="${params.offer_id}"], [data-offer-id="${params.offer_id}"]`
    : params.listing_id
    ? `[data-listing-id="${params.listing_id}"]`
    : "";

  if (offerSelector) {
    const offerCard = page.locator(offerSelector).first();
    if (await offerCard.isVisible().catch(() => false)) {
      const acceptBtn = offerCard.locator('button:has-text("Accept"), [data-et-name="accept_offer"]').first();
      if (await acceptBtn.isVisible().catch(() => false)) {
        await acceptBtn.click();
        await page.waitForTimeout(1000);

        // Confirm if there's a confirmation dialog
        const confirmBtn = page.locator('button:has-text("Accept"), button:has-text("Confirm"), .btn--primary').first();
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click();
          await page.waitForTimeout(2000);
        }

        return { success: true, message: `Offer ${params.offer_id} accepted successfully` };
      }
    }
  }

  // Try to find the accept button on the listing page directly
  if (params.listing_id) {
    await page.goto(`https://poshmark.com/listing/${params.listing_id}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForTimeout(2000);

    const acceptBtn = page.locator('button:has-text("Accept Offer"), [data-et-name="accept_offer"]').first();
    if (await acceptBtn.isVisible().catch(() => false)) {
      await acceptBtn.click();
      await page.waitForTimeout(1000);

      const confirmBtn = page.locator('button:has-text("Accept"), button:has-text("Confirm"), .btn--primary').first();
      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click();
        await page.waitForTimeout(2000);
        return { success: true, message: "Offer accepted successfully" };
      }
    }
  }

  return {
    success: false,
    message: `Could not find accept button for offer ${params.offer_id}. The offer may have expired or the page structure has changed.`,
  };
}

// ─── MCP Server Definition ────────────────────────────────────────────────────

const tools: Tool[] = [
  {
    name: "search_listings",
    description:
      "Search Poshmark for fashion listings by keyword, brand, category, size, and price range",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query / keywords" },
        brand: { type: "string", description: "Brand name (e.g. Nike, Zara, Gucci)" },
        category: {
          type: "string",
          description: "Category (e.g. Women, Men, Kids, Home)",
        },
        size: { type: "string", description: "Size (e.g. S, M, L, XL, 8, 10)" },
        min_price: { type: "number", description: "Minimum price in USD" },
        max_price: { type: "number", description: "Maximum price in USD" },
        sort: {
          type: "string",
          description: "Sort order: relevance, price_asc, price_desc, newest",
          enum: ["relevance", "price_asc", "price_desc", "newest"],
        },
        limit: {
          type: "number",
          description: "Number of results to return (default: 20, max: 50)",
        },
      },
    },
  },
  {
    name: "get_listing_details",
    description: "Get full details of a specific Poshmark listing by ID or URL",
    inputSchema: {
      type: "object",
      properties: {
        listing_id: {
          type: "string",
          description: "Listing ID or full Poshmark listing URL",
        },
      },
      required: ["listing_id"],
    },
  },
  {
    name: "get_my_closet",
    description: "List items in a Poshmark closet (defaults to authenticated user)",
    inputSchema: {
      type: "object",
      properties: {
        username: {
          type: "string",
          description: "Poshmark username (omit to use logged-in user)",
        },
        status: {
          type: "string",
          description: "Filter by status: available, sold, all",
          enum: ["available", "sold", "all"],
        },
        limit: {
          type: "number",
          description: "Number of items to return (default: 50)",
        },
      },
    },
  },
  {
    name: "create_listing",
    description: "Create a new listing in the authenticated user's Poshmark closet",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Listing title (max 80 chars)" },
        description: { type: "string", description: "Item description" },
        category: {
          type: "string",
          description: "Category path (e.g. Women > Tops > Blouses)",
        },
        brand: { type: "string", description: "Brand name" },
        size: { type: "string", description: "Size of the item" },
        condition: {
          type: "string",
          enum: ["NWT", "NWOT", "EUC", "GUC", "Fair", "Poor"],
          description:
            "Item condition: NWT=New with tags, NWOT=New without tags, EUC=Excellent used, GUC=Good used, Fair, Poor",
        },
        original_price: { type: "number", description: "Original retail price in USD" },
        listing_price: { type: "number", description: "Your asking price in USD" },
        color: { type: "string", description: "Primary color" },
        image_paths: {
          type: "array",
          items: { type: "string" },
          description: "Local file paths to images to upload",
        },
      },
      required: [
        "title",
        "description",
        "category",
        "brand",
        "size",
        "condition",
        "original_price",
        "listing_price",
      ],
    },
  },
  {
    name: "get_offers",
    description: "View offers received or sent on Poshmark listings",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["received", "sent", "all"],
          description: "Type of offers to retrieve (default: received)",
        },
        limit: {
          type: "number",
          description: "Number of offers to return (default: 20)",
        },
      },
    },
  },
  {
    name: "accept_offer",
    description: "Accept an offer received on one of your Poshmark listings",
    inputSchema: {
      type: "object",
      properties: {
        offer_id: { type: "string", description: "The offer ID to accept" },
        listing_id: {
          type: "string",
          description: "The listing ID (used if offer_id is not sufficient)",
        },
      },
      required: ["offer_id"],
    },
  },
];

// ─── Server Setup ─────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: "@striderlabs/mcp-poshmark",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case "search_listings": {
        const schema = z.object({
          query: z.string().optional(),
          brand: z.string().optional(),
          category: z.string().optional(),
          size: z.string().optional(),
          min_price: z.number().optional(),
          max_price: z.number().optional(),
          sort: z.enum(["relevance", "price_asc", "price_desc", "newest"]).optional(),
          limit: z.number().min(1).max(50).optional(),
        });
        const params = schema.parse(args);
        const listings = await searchListings(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(listings, null, 2),
            },
          ],
        };
      }

      case "get_listing_details": {
        const schema = z.object({
          listing_id: z.string(),
        });
        const { listing_id } = schema.parse(args);
        const details = await getListingDetails(listing_id);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(details, null, 2),
            },
          ],
        };
      }

      case "get_my_closet": {
        const schema = z.object({
          username: z.string().optional(),
          status: z.enum(["available", "sold", "all"]).optional(),
          limit: z.number().min(1).max(200).optional(),
        });
        const params = schema.parse(args);
        const listings = await getMyCloset(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(listings, null, 2),
            },
          ],
        };
      }

      case "create_listing": {
        const schema = z.object({
          title: z.string().max(80),
          description: z.string(),
          category: z.string(),
          brand: z.string(),
          size: z.string(),
          condition: z.enum(["NWT", "NWOT", "EUC", "GUC", "Fair", "Poor"]),
          original_price: z.number().positive(),
          listing_price: z.number().positive(),
          color: z.string().optional(),
          image_paths: z.array(z.string()).optional(),
        });
        const params = schema.parse(args);
        const result = await createListing(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case "get_offers": {
        const schema = z.object({
          type: z.enum(["received", "sent", "all"]).optional(),
          limit: z.number().min(1).max(100).optional(),
        });
        const params = schema.parse(args);
        const offers = await getOffers(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(offers, null, 2),
            },
          ],
        };
      }

      case "accept_offer": {
        const schema = z.object({
          offer_id: z.string(),
          listing_id: z.string().optional(),
        });
        const params = schema.parse(args);
        const result = await acceptOffer(params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      default:
        return {
          content: [
            {
              type: "text",
              text: `Unknown tool: ${name}`,
            },
          ],
          isError: true,
        };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: "text",
          text: `Error executing ${name}: ${message}`,
        },
      ],
      isError: true,
    };
  }
});

// ─── Entry Point ──────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("@striderlabs/mcp-poshmark server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
