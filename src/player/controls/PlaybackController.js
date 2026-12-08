
import { Toast } from '../../utils/index.js';
import { PLAY, PAUSE, PLAY_CENTER } from '../../constants/icons.js';
import { __, _f } from '../../constants/i18n.js';
import { telemetry } from '../../telemetry/index.js';
import { getValue, setValue } from '../../utils/index.js';
import { VideoStateSwitcher } from './VideoStateSwitcher.js';

/**
 * 播放控制器组件 - 负责播放、暂停、3状态流体切换器、倍速滑杆及相关指示器
 */
export class PlaybackController {
    constructor(playerCore, controlManager) {
        this.playerCore = playerCore;
        this.controlManager = controlManager;
        this.targetVideo = playerCore.targetVideo;
        this.uiElements = playerCore.uiElements || controlManager.uiElements;

        this.playPauseButton = null;
        this.stateSwitcher = null;
        this.playbackRateSlider = null;
        this.updatePlaybackRateSliderFn = null;
        this.pauseIndicator = null;

        // 胶囊巡播运行态
        this._isCapsuleLoopPlaying = false;
        this._capsulePlayIndex = 0;
        this._currentCapsuleStartTime = 0;
        this._currentCapsuleDuration = 30;
        this._isSeekingCapsule = false;
        this._isTourEnded = false;
        this._capsuleTimeUpdateBound = this._handleCapsulePlaybackTick.bind(this);

        this.dragHandler = null;
        this.upHandler = null;

        // 用户主动临时暂停意图锁 (即使视频流未加载，一旦用户点击暂停，就坚决拦截后续自动播放)
        this._userPauseIntent = false;
        this._bindVideoPlaybackGuards();
    }

    _bindVideoPlaybackGuards() {
        if (!this.targetVideo) return;
        this._autoPlayGuardHandler = () => {
            const isPausedByUser = this._userPauseIntent || this.playerCore?.userPauseIntent;
            if (isPausedByUser) {
                try { this.targetVideo.pause(); } catch (_) {}
                Promise.resolve().then(() => {
                    if (this._userPauseIntent || this.playerCore?.userPauseIntent) {
                        try { this.targetVideo.pause(); } catch (_) {}
                        this.updatePlayPauseButton();
                    }
                });
            }
        };
        this.targetVideo.addEventListener('play', this._autoPlayGuardHandler, true);
        this.targetVideo.addEventListener('playing', this._autoPlayGuardHandler, true);
        this.targetVideo.addEventListener('loadeddata', this._autoPlayGuardHandler, true);
        this.targetVideo.addEventListener('canplay', this._autoPlayGuardHandler, true);
        this.targetVideo.addEventListener('canplaythrough', this._autoPlayGuardHandler, true);
        this.targetVideo.addEventListener('timeupdate', () => {
            if ((this._userPauseIntent || this.playerCore?.userPauseIntent) && !this.targetVideo.paused) {
                try { this.targetVideo.pause(); } catch (_) {}
                this.updatePlayPauseButton();
            }
        }, true);
    }

    /**
     * 创建居中 3 状态流体切换器与播放/暂停核心交互
     * @param {HTMLElement} container 按钮容器
     * @returns {HTMLElement} 切换器容器元素
     */
    createPlayPauseButton(container) {
        const playerState = this.playerCore?.options?.playerState;
        const initialMode = this.getPlayMode();
        const soundEnabled = playerState?.settings?.buttonSoundEnabled !== false;

        this.stateSwitcher = new VideoStateSwitcher({
            container,
            initialMode,
            config: {
                width: 216,              // 紧凑 184px，与左右 36px 圆形按键完美对称
                height: 40,             // 统一对齐为 36px
                morphDelay: 380,
                friction: 0.55,
                springStiffness: 320,
                enableSound: soundEnabled
            },
            onModeChange: (newMode) => {
                const prevMode = this.getPlayMode();
                if (playerState?.updateSetting) {
                    playerState.updateSetting('betaPlayMode', newMode);
                } else {
                    setValue('betaPlayMode', newMode);
                }

                if (newMode === 'normal') {
                    // 切回正常模式：停止胶囊拦截，无缝原地连续播放
                    if (this._isCapsuleLoopPlaying) {
                        this.stopCapsulePlayback(false);
                    }
                } else if (newMode === 'preview' || newMode === 'climax') {
                    // 核心逻辑升级：切换到快速预览或精彩重温模式时，
                    // 立刻从当前进度节点开始播放当前循环区域或下一个时间戳节点胶囊，无需再点击暂停与开始！
                    this._isTourEnded = false;
                    this.startCapsulePlaybackFromCurrentTime();
                }

                this.updatePlayPauseButton();
                telemetry.recordFeatureAction('play_mode_change', { mode: newMode });
            },
            onVariantAction: (actionType, mode) => {
                if (actionType === 'toggle') {
                    this.handleMainPlayButtonClick();
                } else if (actionType === 'replay') {
                    this._isTourEnded = false;
                    this.startCapsulePlayback(0);
                } else if (actionType === 'cancel_loop') {
                    const loopManager = this.controlManager?.loopManager;
                    if (loopManager) {
                        loopManager.disableLoop();
                        loopManager.activeTabId = null;
                        if (typeof loopManager.renderTabs === 'function') {
                            loopManager.renderTabs();
                        }
                    }
                    this.updatePlayPauseButton();
                    Toast(__('playbackSingleLoopCleared'), 1800, 'info');
                }
            }
        });

        this.playPauseButton = this.stateSwitcher.wrapper;
        this.updatePlayPauseButton();
        return this.playPauseButton;
    }

    getPlayMode() {
        const playerState = this.playerCore?.options?.playerState;
        const mode = playerState?.settings?.betaPlayMode || getValue('betaPlayMode', 'normal');
        return (mode === 'preview' || mode === 'climax') ? mode : 'normal';
    }

    handleMainPlayButtonClick() {
        const mode = this.getPlayMode();
        const isCurrentlyPlaying = this.targetVideo && !this.targetVideo.paused && !this.targetVideo.ended;

        if (mode === 'normal') {
            if (isCurrentlyPlaying || !this._userPauseIntent) {
                // 用户想要暂停 (无论正在播放还是加载缓冲期)
                this._userPauseIntent = true;
                if (this.playerCore) this.playerCore.userPauseIntent = true;
                this.targetVideo.pause();
                Toast(__('playbackPaused'), 'info');
            } else {
                // 用户确认开播
                this._userPauseIntent = false;
                if (this.playerCore) this.playerCore.userPauseIntent = false;
                this.targetVideo.play().catch(() => {});
                Toast(__('playbackResumed'), 'info');
            }
            this.updatePlayPauseButton();
            telemetry.track('play_toggle', { is_playing: !this._userPauseIntent });
            return;
        }

        // 快速预览 (preview) 或 精彩重温 (climax)
        const loopManager = this.controlManager?.loopManager;
        const tabs = (typeof loopManager?.getActiveTimelineTabs === 'function' ? loopManager.getActiveTimelineTabs() : loopManager?.tabs) || [];
        if (tabs.length === 0) {
            Toast(__('playbackNoHighlights'), 2000, 'info');
            if (isCurrentlyPlaying) {
                this._userPauseIntent = true;
                if (this.playerCore) this.playerCore.userPauseIntent = true;
                this.targetVideo.pause();
            } else {
                this._userPauseIntent = false;
                if (this.playerCore) this.playerCore.userPauseIntent = false;
                this.targetVideo.play().catch(() => {});
            }
            this.updatePlayPauseButton();
            return;
        }

        if (this._isTourEnded) {
            this._isTourEnded = false;
            this._userPauseIntent = false;
            if (this.playerCore) this.playerCore.userPauseIntent = false;
            this.startCapsulePlayback(0);
            return;
        }

        if (isCurrentlyPlaying) {
            this._userPauseIntent = true;
            if (this.playerCore) this.playerCore.userPauseIntent = true;
            this.targetVideo.pause();
        } else {
            this._userPauseIntent = false;
            if (this.playerCore) this.playerCore.userPauseIntent = false;
            if (!this._isCapsuleLoopPlaying) {
                this.startCapsulePlaybackFromCurrentTime();
            } else {
                this.targetVideo.play().catch(() => {});
            }
        }
        this.updatePlayPauseButton();
    }

    updatePlayPauseButton() {
        // 如果用户已预设暂停意图，无论底层 video 状态如何，界面均显示为暂停态
        const isPaused = this._userPauseIntent || (this.targetVideo ? this.targetVideo.paused : true);
        const loopManager = this.controlManager?.loopManager;
        const isCapsuleLocked = Boolean(loopManager && loopManager.loopActive && loopManager.activeTabId);

        if (this.stateSwitcher) {
            this.stateSwitcher.setPlaybackRuntime({
                isPlaying: !isPaused,
                isTourEnded: this._isTourEnded,
                isCapsuleLocked: isCapsuleLocked
            });
        }
    }

    /**
     * 重构右侧倍速切换（1.0x）：
     * 尺寸精致的轻量毛玻璃小圆形胶囊（36px 圆形），与左侧静音按键形成绝对严格的左右对称！
     */
    createPlaybackRateSlider(container) {
        const playbackRateButton = document.createElement('button');
        playbackRateButton.className = 'tm-playback-rate-button';
        
        const savedSpeed = parseFloat(getValue('preferredPlaybackRate', 1.0));
        const initialSpeed = (!isNaN(savedSpeed) && savedSpeed >= 0.5 && savedSpeed <= 4.0) ? savedSpeed : 1.0;
        this.targetVideo.playbackRate = initialSpeed;

        playbackRateButton.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            if (this.targetVideo.playbackRate !== 1.0) {
                this.targetVideo.playbackRate = 1.0;
                setValue('preferredPlaybackRate', 1.0);
                const playerState = this.playerCore?.options?.playerState;
                if (playerState) {
                    playerState.updateSetting('preferredPlaybackRate', 1.0);
                }
                if (this.playerCore) {
                    this.playerCore._activePlaybackRateTarget = 1.0;
                    if (this.playerCore.videoState) {
                        this.playerCore.videoState.playbackRate = 1.0;
                    }
                }
                this.controlManager?.loopManager?.markSharedPreviewSpeedOverridden?.();
                this.syncPlaybackRateSlider(1.0);
                Toast(__('playbackSpeedReset'), 'info');
                if (window.navigator && window.navigator.vibrate) {
                    window.navigator.vibrate(5);
                }
            }
        });

        playbackRateButton.addEventListener('click', (e) => {
            e.stopPropagation();
            const currentSpeed = this.targetVideo.playbackRate;
            let nextSpeed = 1.0;
            
            // 切换序列：1.0x -> 1.2x -> 1.5x -> 2.0x -> 1.0x
            if (currentSpeed === 1.0) nextSpeed = 1.2;
            else if (currentSpeed === 1.2) nextSpeed = 1.5;
            else if (currentSpeed === 1.5) nextSpeed = 2.0;
            else nextSpeed = 1.0;
            
            this.targetVideo.playbackRate = nextSpeed;
            setValue('preferredPlaybackRate', nextSpeed);
            const playerState = this.playerCore?.options?.playerState;
            if (playerState) {
                playerState.updateSetting('preferredPlaybackRate', nextSpeed);
            }
            if (this.playerCore) {
                this.playerCore._activePlaybackRateTarget = nextSpeed;
                if (this.playerCore.videoState) {
                    this.playerCore.videoState.playbackRate = nextSpeed;
                }
            }
            this.controlManager?.loopManager?.markSharedPreviewSpeedOverridden?.();
            this.syncPlaybackRateSlider(nextSpeed);
            Toast(_f('playbackSpeedSet', { speed: nextSpeed }), 'info');
            telemetry.recordFeatureAction('speed_change');
            
            if (window.navigator && window.navigator.vibrate) {
                window.navigator.vibrate(5);
            }
        });
        
        container.appendChild(playbackRateButton);
        this.playbackRateSlider = playbackRateButton;
        
        this.syncPlaybackRateSlider(this.targetVideo.playbackRate);
    }

    syncPlaybackRateSlider(speed) {
        if (this.playbackRateSlider) {
            const speedText = `${speed.toFixed(1)}x`;
            
            let textNode = null;
            for (const child of this.playbackRateSlider.childNodes) {
                if (child.nodeType === Node.TEXT_NODE) {
                    textNode = child;
                    break;
                }
            }
            if (textNode) {
                textNode.textContent = speedText;
            } else {
                const ripples = Array.from(this.playbackRateSlider.querySelectorAll('.tm-ripple, .ripple'));
                this.playbackRateSlider.textContent = speedText;
                ripples.forEach(r => this.playbackRateSlider.appendChild(r));
            }
            
            this.playbackRateSlider.className = 'tm-playback-rate-button';
            if (speed > 1.5) {
                this.playbackRateSlider.classList.add('fast');
            } else if (speed > 1.0) {
                this.playbackRateSlider.classList.add('medium');
            } else {
                this.playbackRateSlider.classList.add('normal');
            }

            telemetry.track('rate_change', { rate: speed });
        }
    }

    showPauseIndicator() {
        if (this.pauseIndicator) {
            if (this.pauseIndicator.parentNode) {
                this.pauseIndicator.parentNode.removeChild(this.pauseIndicator);
            }
            this.pauseIndicator = null;
        }
        
        this.pauseIndicator = document.createElement('div');
        this.pauseIndicator.className = 'mp-pause-indicator';
        
        this.pauseIndicator.innerHTML = PLAY_CENTER;
        this.uiElements.videoWrapper.appendChild(this.pauseIndicator);
        
        requestAnimationFrame(() => {
            this.pauseIndicator.classList.add('visible');
        });
        
        setTimeout(() => {
            if (this.pauseIndicator) {
                this.pauseIndicator.classList.remove('visible');
                setTimeout(() => {
                    if (this.pauseIndicator && this.pauseIndicator.parentNode) {
                        this.pauseIndicator.parentNode.removeChild(this.pauseIndicator);
                        this.pauseIndicator = null;
                    }
                }, 300);
            }
        }, 1000);
    }

    cleanup() {
        this.playbackRateSlider = null;
        this.dragHandler = null;
        this.upHandler = null;
        this.stopCapsulePlayback();
    }

    /**
     * 智能定位：从当前进度节点开始播放当前循环区域或下一个时间戳节点胶囊
     */
    startCapsulePlaybackFromCurrentTime() {
        const loopManager = this.controlManager?.loopManager;
        const tabs = (typeof loopManager?.getActiveTimelineTabs === 'function' ? loopManager.getActiveTimelineTabs() : loopManager?.tabs) || [];
        if (tabs.length === 0) {
            if (this.targetVideo.paused) {
                this.targetVideo.play().catch(() => {});
            }
            this.updatePlayPauseButton();
            return;
        }

        const ct = this.targetVideo.currentTime || 0;

        // 1. 查找当前播放位置是否正好位于某个胶囊区间内
        let targetIndex = tabs.findIndex(tab => {
            const start = (tab.startTime !== undefined && tab.startTime !== null) ? tab.startTime : (tab.time || 0);
            const end = (tab.endTime !== undefined && tab.endTime > start) ? tab.endTime : (start + 5);
            return ct >= (start - 0.2) && ct <= (end + 0.2);
        });

        // 2. 如果没在任何区间内，查找第一个时间戳在当前时间之后的胶囊
        if (targetIndex === -1) {
            targetIndex = tabs.findIndex(tab => {
                const start = (tab.startTime !== undefined && tab.startTime !== null) ? tab.startTime : (tab.time || 0);
                return start >= ct;
            });
        }

        // 3. 若所有胶囊都在当前时间之前，则回滚到第一个胶囊开始循环
        if (targetIndex === -1) {
            targetIndex = 0;
        }

        this.startCapsulePlayback(targetIndex);
    }

    startCapsulePlayback(startIndex = 0) {
        this.playerCore?.cancelInitialSeekGuard?.();
        const loopManager = this.controlManager?.loopManager;
        const tabs = (typeof loopManager?.getActiveTimelineTabs === 'function' ? loopManager.getActiveTimelineTabs() : loopManager?.tabs) || [];
        if (tabs.length === 0) return;

        this._isTourEnded = false;
        this._isCapsuleLoopPlaying = true;
        this._capsulePlayIndex = Math.max(0, Math.min(startIndex, tabs.length - 1));

        this.targetVideo.removeEventListener('timeupdate', this._capsuleTimeUpdateBound);
        this.targetVideo.addEventListener('timeupdate', this._capsuleTimeUpdateBound);

        this._playCurrentCapsule();
    }

    stopCapsulePlayback(shouldPause = true) {
        this._isCapsuleLoopPlaying = false;
        this.targetVideo.removeEventListener('timeupdate', this._capsuleTimeUpdateBound);
        this._setProgressFill(0);
        if (shouldPause && !this.targetVideo.paused) {
            this.targetVideo.pause();
        }
        this.updatePlayPauseButton();
    }

    _playCurrentCapsule() {
        const loopManager = this.controlManager?.loopManager;
        const tabs = (typeof loopManager?.getActiveTimelineTabs === 'function' ? loopManager.getActiveTimelineTabs() : loopManager?.tabs) || [];
        const mode = this.getPlayMode();
        const playerState = this.playerCore?.options?.playerState;

        if (!this._isCapsuleLoopPlaying) {
            return;
        }

        if (tabs.length === 0) {
            this._isTourEnded = true;
            this.stopCapsulePlayback(true);
            return;
        }

        // 默认播放完所有胶囊后继续从第一个胶囊循环播放
        if (this._capsulePlayIndex >= tabs.length || this._capsulePlayIndex < 0) {
            this._capsulePlayIndex = 0;
        }

        const tab = tabs[this._capsulePlayIndex];
        const startTime = (tab.startTime !== undefined && tab.startTime !== null) ? tab.startTime : (tab.time || 0);
        this._currentCapsuleStartTime = startTime;

        if (mode === 'preview') {
            const configuredPreview = playerState?.settings?.previewDurationSeconds || getValue('previewDurationSeconds', 5);
            this._currentCapsuleDuration = Math.max(1, Math.min(60, parseInt(configuredPreview, 10) || 5));
        } else {
            if (tab.startTime !== undefined && tab.endTime !== undefined && tab.endTime > tab.startTime) {
                this._currentCapsuleDuration = tab.endTime - tab.startTime;
            } else {
                const configuredClimax = playerState?.settings?.climaxDurationSeconds || getValue('climaxDurationSeconds', 60);
                this._currentCapsuleDuration = Math.max(5, Math.min(300, parseInt(configuredClimax, 10) || 60));
            }
        }

        // 异步 Seeking 锁
        this._isSeekingCapsule = true;
        this.targetVideo.currentTime = startTime;

        const onSeeked = () => {
            this.targetVideo.removeEventListener('seeked', onSeeked);
            setTimeout(() => {
                this._isSeekingCapsule = false;
            }, 350);
        };
        this.targetVideo.addEventListener('seeked', onSeeked);

        // 立刻启动播放！
        if (this.targetVideo.paused) {
            this.targetVideo.play().catch(() => {});
        }
        if (typeof loopManager?.setActiveTab === 'function') {
            loopManager.setActiveTab(tab.id);
        }
        this._setProgressFill(0);
        this.updatePlayPauseButton();
    }

    _handleCapsulePlaybackTick() {
        if (!this._isCapsuleLoopPlaying || this._isSeekingCapsule || this.targetVideo.seeking) return;
        const mode = this.getPlayMode();
        if (mode === 'normal') {
            this.stopCapsulePlayback(false);
            return;
        }

        const ct = this.targetVideo.currentTime;
        const elapsed = ct - this._currentCapsuleStartTime;
        const pct = Math.max(0, Math.min(100, (elapsed / this._currentCapsuleDuration) * 100));
        this._setProgressFill(pct);

        if (ct >= (this._currentCapsuleStartTime + this._currentCapsuleDuration)) {
            this._capsulePlayIndex++;
            this._playCurrentCapsule();
        }
    }

    _setProgressFill(pct) {
        if (this.stateSwitcher) {
            this.stateSwitcher.setProgressFill(pct);
        }
    }

    cleanup() {
        if (this._autoPlayGuardHandler && this.targetVideo) {
            this.targetVideo.removeEventListener('play', this._autoPlayGuardHandler);
            this.targetVideo.removeEventListener('playing', this._autoPlayGuardHandler);
            this.targetVideo.removeEventListener('loadeddata', this._autoPlayGuardHandler);
            this.targetVideo.removeEventListener('canplay', this._autoPlayGuardHandler);
            this._autoPlayGuardHandler = null;
        }
    }
}
