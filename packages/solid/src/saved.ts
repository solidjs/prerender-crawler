// The server's read of an artifact: what a `prerendered` call in a hybrid build
// answers an SSR call with instead of running the function. Every miss
// returns undefined and the call runs live.
import { ssr, ssrLinkClaim } from "@solidjs/web";
import { decodeResponse } from "@solidjs/web/server-functions/server";
import { decodeArtifact, staticArtifactPathSync } from "./shared.ts";

const FRAME_HEADER = "x-frame-stream";
const FORMAT_HEADER = "x-server-function-format";
const VOID_FORMAT = "9";
// an error, a redirect, or a value enclosed with other queries' data
const NOT_A_VALUE = ["x-server-function-error", "x-server-function-redirect", "x-single-flight"];
// slots, live holes and hydration keys belong to the render that made them
const PER_RENDER = /<!--slot:|<!--lh:|<!--pl-| data-lha=| _hk=|<template id="pl-/;

export type Saved = { value: unknown };

/** Reads and decodes the artifact of a call, or undefined when the call has to run. */
export async function readSaved(
  id: string,
  args: readonly unknown[],
  build: string | undefined
): Promise<Saved | undefined> {
  try {
    const bytes = await artifactReader.read(staticArtifactPathSync(id, args, build));
    const response = bytes && decodeArtifact(bytes);
    if (!response || !response.ok) return undefined;
    if (response.headers.has(FRAME_HEADER)) {
      const html = plainMarkup(await response.text());
      return html === undefined ? undefined : { value: () => ssr(claimLinks(html)) };
    }
    if (
      !response.headers.has(FORMAT_HEADER) ||
      NOT_A_VALUE.some(name => response.headers.has(name))
    )
      return undefined;
    const value = await decodeResponse(response);
    // the decoder answers undefined for a body it does not know, too
    if (value === undefined && response.headers.get(FORMAT_HEADER) !== VOID_FORMAT)
      return undefined;
    return { value };
  } catch {
    // arguments with no address, or an answer that does not decode
    return undefined;
  }
}

// scripts, styles and comments match first, so a link spelled in one is left alone
const ANCHOR = /<(script|style)\b[^]*?<\/\1>|<!--[^]*?-->|<a((?:\s+[^\s=>"]+(?:="[^"]*")?)+)\s*>/g;
const ATTRIBUTE = /([^\s=>"]+)(?:="([^"]*)")?/g;
const ENTITIES: Record<string, string> = { amp: "&", quot: '"', lt: "<", gt: ">", "#39": "'" };

/** Gives saved links the state (`data-active`, `aria-current`) this request's router would. */
export function claimLinks(html: string): string {
  return html.replace(ANCHOR, (tag, _raw, source: string | undefined) => {
    if (source === undefined) return tag;
    const attrs: Record<string, string> = {};
    for (const [, name, value = ""] of source.matchAll(ATTRIBUTE))
      attrs[name] = value.replace(/&(amp|quot|lt|gt|#39);/g, (_, entity) => ENTITIES[entity]);
    return tag.slice(0, -1) + ssrLinkClaim(attrs) + ">";
  });
}

/** The markup of a frame stream that is nothing but one settled block of HTML. */
export function plainMarkup(stream: string): string | undefined {
  const bytes = new TextEncoder().encode(stream);
  const decoder = new TextDecoder();
  let html: string | undefined;
  let complete = false;
  for (let at = 0; at < bytes.length;) {
    const size = /^;0x([0-9a-f]{8});$/.exec(decoder.decode(bytes.subarray(at, at + 12)));
    if (!size) return undefined;
    const end = at + 12 + parseInt(size[1], 16);
    if (end > bytes.length) return undefined;
    const message = JSON.parse(decoder.decode(bytes.subarray(at + 12, end)));
    at = end;
    if (message.type === "start") continue;
    if (!message.r) return undefined;
    for (const [key, record] of Object.entries<any>(message.r)) {
      if (key === ":complete") complete = true;
      else if (key === "" && record?.kind === "html" && html === undefined && !record.holes)
        html = record.value;
      else return undefined;
    }
  }
  return complete && html !== undefined && !PER_RENDER.test(html) ? html : undefined;
}

/** Where artifacts come from; tests swap it. */
export const artifactReader = { read: readFromBuild };

// The build's own copy of the artifacts, compiled into the server output, so
// a read needs no file system and works wherever the server is bundled to.
async function readFromBuild(file: string): Promise<Uint8Array | undefined> {
  const { default: answers } = await import("@solidjs/prerender/answers");
  const load = Object.hasOwn(answers, file) ? answers[file] : undefined;
  return load && new TextEncoder().encode((await load()).default);
}
