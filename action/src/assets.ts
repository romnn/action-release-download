import * as core from "@actions/core";
import * as yaml from "yaml";
import Handlebars, { type HelperOptions } from "handlebars";
import type { Architecture, Platform } from "action-get-release/platform";
import { minimatch } from "minimatch";
import { ensureString } from "./utils.js";

/** What the `case` and `default` blocks of one `switch` share. */
interface SwitchState {
  value: unknown;
  matched: boolean;
}

Handlebars.registerHelper(
  "switch",
  function (this: unknown, value: unknown, options: HelperOptions): string {
    // Blocks inside this one read the innermost `switch`, and the outer one keeps its own state.
    // A copy instead of a frame, because a frame would add a level to `@../`.
    const state: SwitchState = { value, matched: false };
    const data = { ...(options.data as object), switch: state };
    return options.fn(this, { data });
  },
);

Handlebars.registerHelper(
  "case",
  function (
    this: unknown,
    value: unknown,
    options: HelperOptions,
  ): string | undefined {
    const { switch: state } = options.data as { switch?: SwitchState };
    if (state?.matched === false && value === state.value) {
      state.matched = true;
      return options.fn(this);
    }
  },
);

Handlebars.registerHelper(
  "default",
  function (this: unknown, options: HelperOptions): string | undefined {
    const { switch: state } = options.data as { switch?: SwitchState };
    if (!state?.matched) {
      return options.fn(this);
    }
  },
);

/**
 * {{stripPrefix input prefix}}
 *
 * If `input` starts with `prefix`, returns the remainder of the string;
 * otherwise returns `input` unchanged.
 */
Handlebars.registerHelper(
  "stripPrefix",
  (_input: unknown, _prefix: unknown): string => {
    const input: string = ensureString(_input);
    const prefix: string = ensureString(_prefix);

    if (input.startsWith(prefix)) {
      return input.slice(prefix.length);
    }
    return input;
  },
);

/**
 * {{trim input }}
 *
 * Trim leading and trailing whitespace from `input`.
 */
Handlebars.registerHelper("trim", (_input: unknown): string => {
  const input = ensureString(_input);
  return input.trim();
});

export function parseAssets(rawAssets: string): string[] {
  const yamlAssets: unknown = yaml.parse(rawAssets);
  if (Array.isArray(yamlAssets)) {
    return yamlAssets.map((asset) => ensureString(asset));
  } else if (typeof yamlAssets === "string") {
    return [yamlAssets];
  }
  throw new Error(
    `invalid assets "${rawAssets}": must be either string or stringified YAML sequence`,
  );
}

export interface TemplateContext {
  release: {
    tag: string;
    id: string;
  };
  repo: {
    owner: string;
    name: string;
    fullName: string;
  };
  arch: Architecture;
  platform: Platform;
}

export function templateAsset(
  assetTemplate: string,
  context: TemplateContext,
): string {
  const template = Handlebars.compile(assetTemplate);
  return template(context).trim();
}

export function matchAssets<A extends { name: () => string }>(
  assets: A[],
  pattern: string,
): A[] {
  return assets.filter((asset) => {
    const matches = minimatch(asset.name(), pattern);
    core.debug(`"${pattern}" matches "${asset.name()}" = ${matches}`);
    return matches;
  });
}
