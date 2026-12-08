/**
 * 时间与节流防抖相关工具函数
 */


/**
 * 格式化时间为 mm:ss 或 hh:mm:ss
 * @param {number} seconds - 秒数
 * @returns {string} - 格式化后的时间字符串 (如: 02:05 或 1:02:05)
 */
export function formatTime(seconds) {
    if (isNaN(seconds) || seconds < 0) return '0:00';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    
    if (hours > 0) {
        return `${hours}:${minutes < 10 ? '0' : ''}${minutes}:${secs < 10 ? '0' : ''}${secs}`;
    }
    return `${minutes}:${secs < 10 ? '0' : ''}${secs}`;
}

/**
 * 格式化时间（强制包含小时，格式为 HH:MM:SS）
 * @param {number} timeInSeconds - 秒数
 * @returns {string} - 格式化后的时间字符串 (如: 00:02:05)
 */
export function formatTimeWithHours(timeInSeconds) {
    if (isNaN(timeInSeconds) || timeInSeconds < 0) {
        return '00:00:00';
    }
    const totalSeconds = Math.floor(timeInSeconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * 紧凑时间戳格式化：小于 1 小时显示 MM:SS，满 1 小时显示 H:MM:SS（统一采用 Math.floor）
 * @param {number} seconds - 秒数
 * @returns {string}
 */
export function formatCompactTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
        return '00:00';
    }
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}
