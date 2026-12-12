// ==UserScript===
// @name         YouTube Shorts Auto-Scroller (SPA-Aware)
// @namespace    http://tampermonkey.net/
// @version      2.1
// @description  Auto-scrolls YouTube Shorts, robust to SPA navigation and video element reuse. Prevents play/pause on drag.
// @author       Abdullah Anbar
// ==/UserScript==
(function () {
    const INSTANCE_KEY = '__ytShortsAutoScrollerInstance';
    const existingInstance = window[INSTANCE_KEY];
    if (existingInstance && existingInstance.isAlive()) {
        return;
    }
    if (existingInstance && typeof existingInstance.cleanup === 'function') {
        existingInstance.cleanup();
    }

    const BUTTON_ID = 'yt-shorts-auto-scroll-btn';
    const POS_STORAGE_KEY = 'yt-shorts-auto-scroll-btn-pos';
    let autoScroll = false;
    let currentVideo = null;
    let lastVideoKey = null;
    let videoListenerAttached = false;
    let isDragging = false;
    let lastTime = 0; // Track time to detect loops
    let url = location.href;
    let lastPathname = location.pathname;
    let scrollCooldownUntil = 0;
    let lastTriggeredVideo = null;

    let shortsObserver = null;
    let titleObserver = null;
    let debounceTimer = null;
    let reattachTimer = null;
    let setupRetryTimer = null;
    let monitorInterval = null;

    // --- Helper: Check if on Shorts page ---
    function isShortsPage() {
        const path = window.location.pathname;
        return path === '/shorts' || path.startsWith('/shorts/');
    }

    // --- Helper: Get Shorts Video Container ---
    function getShortsVideoContainer() {
        const activeRenderer = document.querySelector('ytd-reel-video-renderer[is-active]');
        if (activeRenderer && activeRenderer.querySelector('video')) {
            const rect = activeRenderer.getBoundingClientRect();
            if (rect.height > 0) return activeRenderer;
        }

        const renderers = document.querySelectorAll('ytd-reel-video-renderer');
        const viewHeight = window.innerHeight;
        const viewCenter = viewHeight / 2;

        let bestRenderer = null;
        let minDistance = Infinity;

        for (const renderer of renderers) {
            // Must contain a video to be valid
            if (!renderer.querySelector('video')) continue;

            const rect = renderer.getBoundingClientRect();
            if (rect.height === 0) continue; // Ignore hidden elements
            const center = rect.top + (rect.height / 2);
            const distance = Math.abs(center - viewCenter);

            if (distance < minDistance) {
                minDistance = distance;
                bestRenderer = renderer;
            }
        }

        return bestRenderer || document.querySelector('ytd-reel-video-renderer');
    }

    function findActiveShortsVideo() {
        const container = getShortsVideoContainer();
        const containerVideo = container ? container.querySelector('video') : null;
        if (containerVideo) return containerVideo;

        const fallbackSelectors = [
            'ytd-shorts #shorts-player video',
            'ytd-shorts video.html5-main-video',
            '#shorts-player video',
            'ytd-shorts video'
        ];
        for (const selector of fallbackSelectors) {
            const videos = document.querySelectorAll(selector);
            for (const video of videos) {
                if (video.closest('ytd-miniplayer')) continue;
                const rect = video.getBoundingClientRect();
                if (rect.height > 0) return video;
            }
        }
        return null;
    }

    // --- Helper: Save/Load Button Position ---
    function saveButtonPosition(x, y) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ x, y }));
    }

    function loadButtonPosition() {
        try {
            return JSON.parse(localStorage.getItem(POS_STORAGE_KEY));
        } catch {
            return null;
        }
    }

    // --- Helper: Position Button Relative to Shorts Video ---
    function positionButton(button, pos) {
        const viewWidth = window.innerWidth;
        const viewHeight = window.innerHeight;
        const buttonWidth = button.offsetWidth || 96;
        const buttonHeight = button.offsetHeight || 36;

        // Check if the saved position is valid and within the viewport
        const useSavedPos = pos &&
            Number.isFinite(pos.x) &&
            Number.isFinite(pos.y) &&
            pos.x >= 0 && pos.x <= Math.max(0, viewWidth - buttonWidth) &&
            pos.y >= 0 && pos.y <= Math.max(0, viewHeight - buttonHeight);

        button.style.position = 'fixed';

        if (useSavedPos) {
            button.style.left = pos.x + 'px';
            button.style.top = pos.y + 'px';
            return;
        }

        // Default: Top Left of the Shorts player (clear of YouTube's top bar)
        const container = getShortsVideoContainer();
        const rect = container ? container.getBoundingClientRect() : null;
        const margin = 20;

        if (rect && rect.width > 0 && rect.height > 0) {
            const left = Math.max(8, Math.min(rect.left + margin, viewWidth - buttonWidth - 8));
            const top = Math.max(68, Math.min(rect.top + margin, viewHeight - buttonHeight - 8));
            button.style.left = left + 'px';
            button.style.top = top + 'px';
        } else {
            button.style.left = '20px';
            button.style.top = '76px';
        }
    }

    // --- Helper: Make Button Draggable ---
    function makeButtonDraggable(button) {
        let offsetX = 0, offsetY = 0;
        let startX = 0, startY = 0;
        let hasDragged = false; // Reset on each mousedown
        const DRAG_THRESHOLD_PX = 5;

        function onMouseMove(e) {
            if (!isDragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!hasDragged && Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD_PX) return;
            hasDragged = true;

            const buttonWidth = button.offsetWidth;
            const buttonHeight = button.offsetHeight;
            const viewWidth = window.innerWidth;
            const viewHeight = window.innerHeight;

            let x = e.clientX - offsetX;
            let y = e.clientY - offsetY;

            x = Math.max(0, Math.min(x, viewWidth - buttonWidth));
            y = Math.max(0, Math.min(y, viewHeight - buttonHeight));

            button.style.left = x + 'px';
            button.style.top = y + 'px';
        }

        function onMouseUp() {
            if (!isDragging) return;
            isDragging = false;
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('blur', onMouseUp);

            if (hasDragged) {
                saveButtonPosition(parseInt(button.style.left, 10), parseInt(button.style.top, 10));
            }
        }

        button.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;
            isDragging = true;
            hasDragged = false;
            offsetX = e.clientX - button.getBoundingClientRect().left;
            offsetY = e.clientY - button.getBoundingClientRect().top;
            startX = e.clientX;
            startY = e.clientY;
            document.body.style.userSelect = 'none';

            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp, { once: true });
            window.addEventListener('blur', onMouseUp, { once: true });
        });

        // Intercept clicks immediately following a drag
        button.addEventListener('click', function (e) {
            if (hasDragged) {
                e.stopImmediatePropagation();
                e.preventDefault();
                hasDragged = false;
            }
        }, true);
    }

    // --- Helper: Reposition Button on Resize/Navigation ---
    function repositionButton() {
        if (isDragging) return;
        const button = document.getElementById(BUTTON_ID);
        if (!button) return;
        const pos = loadButtonPosition();
        positionButton(button, pos);
    }

    // --- Helper: Build Trusted-Types-safe Button Content ---
    function createButtonContent(isPlaying) {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('width', '18');
        svg.setAttribute('height', '18');

        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute(
            'd',
            isPlaying
                ? 'M6 19h4V5H6v14zm8-14v14h4V5h-4z'
                : 'M8 5v14l11-7z'
        );
        svg.appendChild(path);

        const label = document.createElement('span');
        label.textContent = isPlaying ? 'Stop' : 'Start';

        return [svg, label];
    }

    // --- Helper: Create or Remove Button ---
    function injectButton() {
        if (!document.body || document.getElementById(BUTTON_ID)) return;
        const button = document.createElement('button');
        button.id = BUTTON_ID;
        button.type = 'button';

        button.style.position = 'fixed';
        button.style.height = '36px';
        button.style.padding = '0 16px';
        button.style.color = '#fff';
        button.style.border = 'none';
        button.style.borderRadius = '18px';
        button.style.cursor = 'pointer';
        button.style.fontWeight = 'bold';
        button.style.fontSize = '14px';
        button.style.fontFamily = '"Roboto", "Arial", sans-serif';
        button.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.25)';
        button.style.transition = 'transform 0.2s ease, box-shadow 0.2s ease, background-color 0.2s ease';
        button.style.display = 'flex';
        button.style.alignItems = 'center';
        button.style.gap = '8px';
        button.style.zIndex = '9999999';

        button.onmouseenter = () => {
            button.style.transform = 'scale(1.05)';
            button.style.boxShadow = '0 4px 12px rgba(0, 0, 0, 0.3)';
        };
        button.onmouseleave = () => {
            button.style.transform = 'scale(1)';
            button.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.25)';
        };

        makeButtonDraggable(button);
        button.addEventListener('click', toggleAutoScroll);

        document.body.appendChild(button);
        updateButtonState();
        positionButton(button, loadButtonPosition());

        window.addEventListener('resize', repositionButton);
    }

    function removeButton() {
        const btn = document.getElementById(BUTTON_ID);
        if (btn) btn.remove();
        window.removeEventListener('resize', repositionButton);
        isDragging = false;
    }

    // --- Toggle Auto-Scroll ---
    function startMonitorLoop() {
        if (monitorInterval) return;
        monitorInterval = setInterval(() => {
            if (!autoScroll || !isShortsPage()) return;
            attachVideoListener();
            if (currentVideo) {
                checkVideoProgress(currentVideo);
            }
        }, 350);
    }

    function stopMonitorLoop() {
        if (monitorInterval) {
            clearInterval(monitorInterval);
            monitorInterval = null;
        }
    }

    function toggleAutoScroll(e) {
        if (e) e.stopPropagation();
        autoScroll = !autoScroll;
        updateButtonState();
        if (autoScroll) {
            scrollCooldownUntil = 0;
            attachVideoListener();
            startMonitorLoop();
        } else {
            stopMonitorLoop();
            detachVideoListener();
        }
    }

    function updateButtonState() {
        const button = document.getElementById(BUTTON_ID);
        if (!button) return;

        // Avoid innerHTML because YouTube enforces Trusted Types (TrustedHTML).
        button.replaceChildren(...createButtonContent(autoScroll));
        button.style.backgroundColor = autoScroll ? '#007BFF' : '#673AB7';
    }

    // --- Find Next Button Robustly ---
    function isVisibleEnabledButton(btn) {
        if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
            return false;
        }
        const rect = btn.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function findNextButton() {
        // Primary: YouTube Shorts' navigation down button (outside ytd-reel-video-renderer)
        const primarySelectors = [
            'ytd-shorts #navigation-button-down button',
            '#navigation-button-down button',
            '#navigation-button-down yt-button-shape button',
        ];
        for (const selector of primarySelectors) {
            const btn = document.querySelector(selector);
            if (isVisibleEnabledButton(btn)) return btn;
        }

        // Secondary: aria-label match scoped to Shorts UI
        const scope = document.querySelector('ytd-shorts') || getShortsVideoContainer();
        if (!scope) return null;

        const ariaSelectors = [
            'button[aria-label*="Next" i]',
            'button[aria-label*="Siguiente" i]',
            'button[aria-label*="Próximo" i]',
            'button[aria-label*="Sonraki" i]',
            'button[aria-label*="Следующее" i]',
            'button[aria-label*="Suivant" i]',
            'button[aria-label*="Volgende" i]',
            'button[aria-label*="Nächste" i]',
            'button[aria-label*="次へ"]',
            'button[aria-label*="다음"]',
            'button[aria-label*="下一個"]',
            'button[aria-label*="下一步"]',
        ];
        for (const selector of ariaSelectors) {
            const btn = scope.querySelector(selector);
            if (isVisibleEnabledButton(btn)) return btn;
        }
        return null;
    }

    // --- Scroll to Next Short ---
    function scrollToNext() {
        const nextButton = findNextButton();
        if (nextButton) {
            nextButton.click();
            return;
        }

        // Fallback: ArrowDown bubbles through document/window to YouTube's Shorts key handler
        const target = document.querySelector('ytd-shorts') || document.body || document;
        target.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            keyCode: 40,
            code: 'ArrowDown',
            which: 40,
            bubbles: true,
            cancelable: true,
            composed: true
        }));
    }

    function triggerNextShort(video) {
        if (!autoScroll) return;
        if (Date.now() < scrollCooldownUntil) return;

        scrollCooldownUntil = Date.now() + 1200;
        lastTriggeredVideo = video;
        detachVideoListener();
        lastTime = 0;

        scrollToNext();

        clearTimeout(reattachTimer);
        reattachTimer = setTimeout(() => {
            attachVideoListener();
        }, 1000);
    }

    // --- Video Progress Handler ---
    function checkVideoProgress(video) {
        if (!video || !autoScroll || video !== currentVideo) return;
        if (Date.now() < scrollCooldownUntil) return;

        const currentTime = video.currentTime;
        const duration = video.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;

        // 1. Standard End Detection (capped for ultra-short clips)
        const endThreshold = Math.min(0.45, duration * 0.25);
        const isNearEnd = (duration - currentTime) < endThreshold;

        // 2. Loop Detection: Time dropped significantly AND we were previously near the end
        const isLooping = currentTime < lastTime && lastTime > (duration * 0.8);

        if ((isNearEnd || isLooping) && !video.paused) {
            triggerNextShort(video);
        } else {
            lastTime = currentTime;
        }
    }

    function handleTimeUpdate(event) {
        checkVideoProgress(event.target);
    }

    function handleVideoEnded(event) {
        const video = event.target;
        if (!video || !autoScroll || video !== currentVideo) return;
        triggerNextShort(video);
    }

    // --- Attach/Detach Video Listener ---
    function attachVideoListener() {
        if (!autoScroll || !isShortsPage()) return;

        const shortsVideo = findActiveShortsVideo();
        if (!shortsVideo) return;

        // During transition cooldown, don't re-attach to the video that just triggered scroll
        if (Date.now() < scrollCooldownUntil && shortsVideo === lastTriggeredVideo) {
            return;
        }

        const videoSrc = shortsVideo.currentSrc || shortsVideo.src || '';
        const videoKey = `${location.pathname}|${videoSrc}`;
        if (videoListenerAttached && currentVideo === shortsVideo && lastVideoKey === videoKey) {
            return;
        }

        detachVideoListener();
        shortsVideo.addEventListener('timeupdate', handleTimeUpdate);
        shortsVideo.addEventListener('ended', handleVideoEnded);
        videoListenerAttached = true;
        lastTime = shortsVideo.currentTime || 0;
        lastVideoKey = videoKey;
        currentVideo = shortsVideo;
    }

    function detachVideoListener() {
        if (currentVideo) {
            currentVideo.removeEventListener('timeupdate', handleTimeUpdate);
            currentVideo.removeEventListener('ended', handleVideoEnded);
        }
        videoListenerAttached = false;
        lastVideoKey = null;
        currentVideo = null;
    }

    // --- Performance-Optimized Observer Logic ---
    function debounce(func, delay) {
        return function (...args) {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => func.apply(this, args), delay);
        };
    }

    const debouncedRepositionButton = debounce(repositionButton, 100);

    function handlePageChange() {
        if (shortsObserver) {
            shortsObserver.disconnect();
            shortsObserver = null;
        }
        clearTimeout(debounceTimer);
        clearTimeout(setupRetryTimer);

        if (isShortsPage()) {
            injectButton();

            const setupShortsObserver = () => {
                if (!isShortsPage()) return;
                const shortsContainer = document.querySelector('ytd-shorts #items') || document.querySelector('ytd-shorts');
                if (shortsContainer) {
                    shortsObserver = new MutationObserver((mutations) => {
                        const hasRelevantChanges = mutations.some(m => m.type === 'childList');
                        if (!hasRelevantChanges) return;

                        if (autoScroll) {
                            attachVideoListener();
                        }
                        debouncedRepositionButton();
                    });

                    shortsObserver.observe(shortsContainer, { childList: true, subtree: true });
                    repositionButton();
                } else {
                    setupRetryTimer = setTimeout(setupShortsObserver, 500);
                }
            };
            setupShortsObserver();

            if (autoScroll) {
                attachVideoListener();
                startMonitorLoop();
                clearTimeout(reattachTimer);
                reattachTimer = setTimeout(attachVideoListener, 500);
            }
        } else {
            stopMonitorLoop();
            removeButton();
            detachVideoListener();
            autoScroll = false;
            scrollCooldownUntil = 0;
            lastTriggeredVideo = null;
        }
    }

    function checkUrlChange() {
        if (url !== location.href || lastPathname !== location.pathname) {
            const pathChanged = lastPathname !== location.pathname;
            url = location.href;
            lastPathname = location.pathname;
            if (pathChanged && isShortsPage()) {
                // Allow immediate attachment if a new video element is already mounted
                const shortsVideo = findActiveShortsVideo();
                if (shortsVideo && shortsVideo !== lastTriggeredVideo) {
                    scrollCooldownUntil = 0;
                }
            }
            handlePageChange();
        }
    }

    // --- Message Listener for Popup ---
    function handleRuntimeMessage(request, sender, sendResponse) {
        if (request?.action === 'resetButtonPosition') {
            localStorage.removeItem(POS_STORAGE_KEY);
            repositionButton();
            sendResponse({ status: 'success' });
        }
    }

    function cleanup() {
        stopMonitorLoop();
        removeButton();
        detachVideoListener();
        if (shortsObserver) {
            shortsObserver.disconnect();
            shortsObserver = null;
        }
        if (titleObserver) {
            titleObserver.disconnect();
            titleObserver = null;
        }
        clearTimeout(debounceTimer);
        clearTimeout(reattachTimer);
        clearTimeout(setupRetryTimer);
        window.removeEventListener('yt-navigate-finish', checkUrlChange);
        window.removeEventListener('popstate', checkUrlChange);
        try {
            chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
        } catch {
            // Extension context already invalidated
        }
        if (window[INSTANCE_KEY]?.cleanup === cleanup) {
            delete window[INSTANCE_KEY];
        }
    }

    function initialize() {
        chrome.runtime.onMessage.addListener(handleRuntimeMessage);

        titleObserver = new MutationObserver(checkUrlChange);
        const titleElement = document.querySelector('head > title');
        if (titleElement) {
            titleObserver.observe(titleElement, {
                childList: true,
                characterData: true,
                subtree: true
            });
        }

        window.addEventListener('yt-navigate-finish', checkUrlChange);
        window.addEventListener('popstate', checkUrlChange);

        handlePageChange();
    }

    window[INSTANCE_KEY] = {
        isAlive: () => {
            try {
                return Boolean(chrome.runtime?.id);
            } catch {
                return false;
            }
        },
        cleanup
    };

    initialize();
})();
