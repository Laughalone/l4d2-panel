'use strict';

class PanelError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'PanelError';
    this.code = code;
    this.status = status;
  }
}

class RconError extends PanelError {
  constructor(message, code, status = 502) {
    super(message, code, status);
    this.name = 'RconError';
  }
}

function explainFsError(err) {
  if (!err || !err.code) return null;
  const messages = {
    EACCES: '無法存取檔案（權限不足或唯讀）。若資料夾由 Google 雲端硬碟同步，請取消唯讀屬性後再試。',
    EPERM: '無法修改檔案（權限被拒絕或檔案為唯讀）。請檢查內容是否被鎖定。',
    EROFS: '目標位於唯讀檔案系統，無法寫入。',
    EBUSY: '檔案使用中（可能被 srcds 鎖定）。可先以 RCON 卸載插件後再試。',
    ENOSPC: '磁碟空間不足。',
    ENOENT: '找不到檔案或目錄。',
    ENOTDIR: '路徑中間有一個檔案而不是資料夾。',
  };
  const message = messages[err.code];
  if (!message) return null;
  const status = err.code === 'ENOENT' ? 404 : 409;
  return new PanelError(message, err.code, status);
}

module.exports = { PanelError, RconError, explainFsError };
