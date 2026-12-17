/**
 * The one iframe both previews render. WebPreview and PhonePreview mint the
 * signed sandbox URL with usePreviewToken and pass the result here, so their
 * bars can read the URL too. PreviewBootScreen covers the frame until the
 * app page loads, and while the project holds only the template; the error
 * and blocked states have their own alert. The page keeps it mounted across the views. The
 * Vite HMR WebSocket of the app inside then survives a view switch. It tells
 * the dev bridge of the app when the select mode starts or stops, and posts
 * the draft theme of the Thème sheet. It passes each bridge message, also a
 * page change, to `onBridgeMessage`.
 */

import type { PreviewBridgeMessage } from "@wandit/contracts";
import type { AppThemeFile } from "@wandit/contracts/v2/app-theme";
import { Button } from "@wandit/ui/components/button";
import { cn } from "@wandit/ui/lib/utils";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
	type CSSProperties,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";

import { useTranslation } from "@/lib/i18n";
import type { BootContext } from "../../lib/boot-state";
import { BOOT_EASE } from "../../lib/constants";
import { previewSrcFor } from "../../lib/helpers";
import { usePreviewMessages } from "../../lib/use-preview-messages";
import type { UsePreviewToken } from "../../lib/use-preview-token";
import { PreviewBootScreen } from "./preview-boot-screen";

// The generated app must not navigate the builder: no allow-top-navigation.
// The frame is on the `wanditpreview.app` origin, not the builder origin.
// So allow-same-origin with allow-scripts gives the app its own cookies only.
// allow-downloads lets file exports (`saveFile` / `<a download>`) work in the preview.
const PREVIEW_IFRAME_SANDBOX =
	"allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads";

// The button of the error overlay: Retry, or the link to a new tab. It has the look of the amber button of the device card in device-panel.tsx.
// The overlay is night in both themes, so the button is amber with navy text. The kit gives the corner.
const ALERT_BUTTON_CLASS =
	"bg-spark px-4 font-grotesk font-medium text-[13px] text-night shadow-key hover:bg-spark/90 active:translate-y-px";

/** Props of the preview iframe panel. */
export type PreviewPanelProps = {
	/** The open project. The boot screen wakes its sandbox. */
	projectId: string;
	/** The token state and its commands, from usePreviewToken in the parent. A new URL reloads the frame. */
	preview: UsePreviewToken;
	/** Page of the app to load, like `/` or `/login?next=%2F`. A change loads that page. Default `/`. */
	path?: string;
	/** Accessible name of the iframe. The parent builds it from the project name. */
	title: string;
	/** Classes of the panel box that holds the iframe. The web preview draws the rounded sheet of the mobile viewport here. */
	className: string;
	/** Inline styles of the panel box. The web preview sets the viewport width here; a width change never touches src. */
	style?: CSSProperties;
	/**
	 * Layout width of the app in CSS px, and the scale that fits it into the
	 * box. The phone preview passes the device width; the web preview leaves
	 * it out and the iframe fills the box.
	 */
	frameViewport?: { widthPx: number; scale: number };
	/** The running turn and the backend state. The boot screen shows the real start-up steps from them. */
	bootContext: BootContext;
	/** True while the user picks elements in the app. Only the web preview turns it on. */
	isSelecting?: boolean;
	/**
	 * The draft theme of the Thème sheet, which the app shows in place of its theme.json.
	 * Null tells the app to show its saved theme again. Only the web preview sets it.
	 */
	liveTheme?: AppThemeFile | null;
	/** Gets each valid message of the dev bridge in the app: ready, a runtime error, a pick, Escape, or a page change. */
	onBridgeMessage?: (message: PreviewBridgeMessage) => void;
	/** Runs on each `load` of the iframe. usePreviewRuntimeErrors then shows the kept errors when no bridge said ready. */
	onFrameLoad?: () => void;
};

/**
 * Renders the preview iframe once the token mint answers, under the boot
 * screen until its first `load` and a first version exists. No key on the
 * iframe: a reload mints a new token, and the new src reloads the frame.
 */
export function PreviewPanel({
	projectId,
	preview,
	path = "/",
	title,
	className,
	style,
	frameViewport,
	bootContext,
	isSelecting = false,
	liveTheme = null,
	onBridgeMessage,
	onFrameLoad,
}: PreviewPanelProps) {
	const { t } = useTranslation();
	const { status, previewUrl, tabUrl, errorText, refresh, markNotRunning } =
		preview;
	const frameRef = useRef<HTMLIFrameElement>(null);
	// True after the iframe fired `load`. A token swap keeps the same frame, so the boot screen does not come back.
	const [isFrameLoaded, setIsFrameLoaded] = useState(false);
	// A dropped frame (not-running, error, blocked) must show the boot screen again when the next frame mounts.
	if (status !== "ready" && isFrameLoaded) setIsFrameLoaded(false);
	// The template is not the user's app, so a loaded frame stays covered until a turn changes a file.
	// The frame still loads under the cover, so the first version shows at once when the flag flips.
	const isAppShown = isFrameLoaded && bootContext.hasCodeChanges;

	// Tells the bridge in the app to start or stop the select mode.
	const postSelectMode = useEffectEvent((active: boolean) => {
		const frameWindow = frameRef.current?.contentWindow;
		if (previewUrl === null || !frameWindow) return;
		// The exact preview origin, never "*": no other page may get the message.
		frameWindow.postMessage(
			{ type: "wandit:select-mode", active },
			new URL(previewUrl).origin,
		);
	});
	useEffect(() => {
		postSelectMode(isSelecting);
	}, [isSelecting]);

	// Tells the bridge in the app to show a draft theme, or the saved theme for null.
	const postTheme = useEffectEvent((theme: AppThemeFile | null) => {
		const frameWindow = frameRef.current?.contentWindow;
		if (previewUrl === null || !frameWindow) return;
		// The exact preview origin, never "*": no other page may get the message.
		frameWindow.postMessage(
			{ type: "wandit:theme", theme },
			new URL(previewUrl).origin,
		);
	});
	useEffect(() => {
		postTheme(liveTheme);
	}, [liveTheme]);

	// The proxy error pages report a dead token or a stopped sandbox. The
	// bridge in the app reports its start, errors, picks, and pages.
	usePreviewMessages({
		previewUrl,
		frameRef,
		onTokenExpired: refresh,
		onNotRunning: markNotRunning,
		onBridgeMessage: (message) => {
			// A page load resets the bridge, so it gets the select mode again.
			if (message.type === "wandit:bridge-ready" && isSelecting) {
				postSelectMode(true);
			}
			// A page load also drops the draft theme. WebPreview drops a stale draft, so a draft here is current.
			if (message.type === "wandit:bridge-ready" && liveTheme !== null) {
				postTheme(liveTheme);
			}
			onBridgeMessage?.(message);
		},
	});

	if (status === "error" || status === "blocked") {
		return (
			<div
				role="alert"
				className={cn(
					// Both callers draw the panel on a night ground, so the alert takes the dark tokens.
					// `relative` paints it over the dotted layer of the web stage, like the normal root.
					"dark relative flex flex-col items-center justify-center gap-3 px-4",
					className,
				)}
				style={style}
			>
				<p className="text-center text-sm text-white/70">
					{status === "blocked"
						? t("appBuilder.preview.frameBlocked")
						: errorText}
				</p>
				{/* A retry cannot show the frame: every mint keeps `blocked` until a reload. The run host of the tab needs no frame claims; it sets a first-party cookie. */}
				{status === "blocked" && tabUrl !== null ? (
					<Button asChild size="sm" className={ALERT_BUTTON_CLASS}>
						<a
							href={previewSrcFor(tabUrl, path)}
							target="_blank"
							rel="noopener noreferrer"
						>
							{t("appBuilder.topBar.openExternal")}
						</a>
					</Button>
				) : (
					<Button size="sm" className={ALERT_BUTTON_CLASS} onClick={refresh}>
						{t("appBuilder.preview.retry")}
					</Button>
				)}
			</div>
		);
	}

	return (
		// Motion drops its transforms for users who ask for reduced motion; the fades stay.
		<MotionConfig reducedMotion="user">
			<div className={cn("relative overflow-hidden", className)} style={style}>
				{status === "ready" && previewUrl !== null ? (
					<motion.iframe
						ref={frameRef}
						src={previewSrcFor(previewUrl, path)}
						title={title}
						sandbox={PREVIEW_IFRAME_SANDBOX}
						onLoad={() => {
							setIsFrameLoaded(true);
							onFrameLoad?.();
						}}
						// The boot screen covers the frame until the app shows, so keyboard focus and screen readers skip it.
						inert={!isAppShown}
						// ph-no-capture: PostHog replay records an empty box without the src. The frame host label is a bearer secret for the whole run.
						className="ph-no-capture block size-full border-0 bg-transparent"
						// The iframe keeps the device width and a height that fills the
						// box after the scale. Physical top and left: the scale origin
						// is the top-left corner in RTL too.
						style={
							frameViewport === undefined
								? undefined
								: {
										position: "absolute",
										top: 0,
										left: 0,
										width: frameViewport.widthPx,
										height: `${100 / frameViewport.scale}%`,
										originX: 0,
										originY: 0,
									}
						}
						initial={false}
						animate={{
							scale: (isAppShown ? 1 : 0.985) * (frameViewport?.scale ?? 1),
						}}
						transition={{ duration: 0.38, delay: 0.04, ease: BOOT_EASE }}
					/>
				) : null}
				{/* No initial={false} here: motion keeps it in context and would skip the first fade of every later child, like the amber buttons of the drawing. */}
				<AnimatePresence>
					{isAppShown ? null : (
						<motion.div
							key="boot"
							className="absolute inset-0"
							exit="leave"
							variants={{ leave: { opacity: 0 } }}
							transition={{ duration: 0.26, ease: BOOT_EASE }}
						>
							<PreviewBootScreen
								projectId={projectId}
								tokenStatus={status}
								bootContext={bootContext}
							/>
						</motion.div>
					)}
				</AnimatePresence>
			</div>
		</MotionConfig>
	);
}
