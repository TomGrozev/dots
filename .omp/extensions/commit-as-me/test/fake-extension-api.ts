/**
 * Minimal ExtensionAPI and UI stubs for unit-testing the extension wiring
 * without omp. Only the surface commit-as-me touches.
 */
import type {
	ExtensionContext,
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { z } from "@oh-my-pi/pi-coding-agent";

export class FakeExtensionAPI {
	/** Registered tools, keyed by name (for driving `execute` directly). */
	tools: Record<string, ToolDefinition> = {};
	/** Schema builder the extension uses to author tool parameters. */
	zod = z;

	registerTool(tool: ToolDefinition): void {
		this.tools[tool.name] = tool;
	}
}

/** Scriptable ui surface: canned answers by FIFO queue, notifications recorded. */
export interface FakeUiSurface {
	select(title: string, options: unknown[], dialogOptions?: ExtensionUIDialogOptions): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	/** Present only when the test supplies `script.forms`, so select-fallback tests keep an older host. */
	formDialog?(html: string, dialogOptions?: ExtensionUIDialogOptions): Promise<ExtensionFormDialogResult | undefined>;
}

export interface FakeUiRecord {
	// options are recorded raw (plain strings or {label, description} objects)
	// so tests can assert labels and descriptions.
	selectCalls: {
		title: string;
		options: (string | { label: string; description?: string })[];
		dialogOptions: ExtensionUIDialogOptions | undefined;
	}[];
	// The submitted HTML is recorded verbatim so tests can assert the form's
	// rows, the checked default, and the escaped message payload.
	formCalls: { html: string; dialogOptions: ExtensionUIDialogOptions | undefined }[];
	notifications: { message: string; type: "info" | "warning" | "error" | undefined }[];
}

/**
 * Build a scriptable fake `ExtensionUIContext` (cast to the full SDK type at the
 * call site) plus a builder for a fake `ExtensionContext`. `script.selects` and
 * `script.forms` are consumed FIFO; an exhausted queue resolves `undefined`,
 * which the tool treats as a decline.
 */
export function makeFakeUi(
	script: { selects?: (string | undefined)[]; forms?: (ExtensionFormDialogResult | undefined)[] } = {},
) {
	const selectCalls: FakeUiRecord["selectCalls"] = [];
	const formCalls: FakeUiRecord["formCalls"] = [];
	const notifications: FakeUiRecord["notifications"] = [];
	const selectAnswers = [...(script.selects ?? [])];
	const formAnswers = [...(script.forms ?? [])];

	const ui: FakeUiSurface = {
		async select(title, options, dialogOptions) {
			selectCalls.push({
				title,
				options: [...(options as (string | { label: string; description?: string })[])],
				dialogOptions,
			});
			return selectAnswers.shift();
		},
		notify(message, type) {
			notifications.push({ message, type });
		},
	};

	// Only hosts with a form surface get one; a test that supplies `forms`
	// opts into the form path, every other test exercises the select fallback.
	if (script.forms) {
		ui.formDialog = async (html, dialogOptions) => {
			formCalls.push({ html, dialogOptions });
			return formAnswers.shift();
		};
	}

	const ctx = (overrides: { mode?: string; hasUI?: boolean; cwd?: string } = {}): Partial<ExtensionContext> =>
		({
			ui,
			mode: overrides.mode ?? "tui",
			hasUI: overrides.hasUI ?? true,
			cwd: overrides.cwd ?? process.cwd(),
		}) as unknown as Partial<ExtensionContext>;

	return { ui, selectCalls, formCalls, notifications, selectAnswers, formAnswers, ctx };
}
