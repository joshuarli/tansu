import type { LoupeParsedPage } from "./parsed-page.ts";

export interface ListExtractorsResponse {
  extractorNames: string[];
}

export interface ParsePageRequest {
  action: "parsePage";
  pageHtml: string;
  pageUrl: string;
  extractorName: string;
}

export interface ListExtractorsRequest {
  action: "listExtractors";
}

export interface DownloadReaderFixturesRequest {
  action: "downloadFixtures";
  rawPageHtml: string;
  extractedContentHtml: string;
  extractedContentMarkdown: string | null;
  readerUiHtml: string;
  downloadSlug: string;
  extractorName: string;
}

export type DownloadReaderFixturesResponse = { ok: true } | { ok: false; error: string };

export interface OpenObsidianUrlRequest {
  action: "openObsidian";
  obsidianUrl: string;
}

export type OpenObsidianUrlResponse = { ok: true } | { ok: false; error: string };

export interface ToggleReaderMessage {
  action: "toggle";
}

export type ContentScriptMessage = ToggleReaderMessage;

export type ServiceWorkerRequest =
  | ParsePageRequest
  | ListExtractorsRequest
  | DownloadReaderFixturesRequest
  | OpenObsidianUrlRequest;

export type ParsePageResponse =
  | { ok: true; parsedPage: LoupeParsedPage }
  | { ok: false; error: string };
