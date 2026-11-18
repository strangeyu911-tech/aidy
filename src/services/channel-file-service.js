const path = require("path");

const { resolveSelectedAccount } = require("../adapters/channel/weixin/account-store");
const { loadPersistedContextTokens } = require("../adapters/channel/weixin/context-token-store");
const { resolvePreferredSenderId } = require("../core/default-targets");
const { evaluateSendableFile, collectAllowedSendRoots } = require("./sendable-file-policy");

class ChannelFileService {
  constructor({ config, channelAdapter, sessionStore }) {
    this.config = config;
    this.channelAdapter = channelAdapter;
    this.sessionStore = sessionStore;
  }

  async sendToCurrentChat({ filePath = "", userId = "" } = {}, context = {}) {
    const account = resolveSelectedAccount(this.config);
    const targetUserId = normalizeText(userId)
      || normalizeText(context?.senderId)
      || resolvePreferredSenderId({
        config: this.config,
        accountId: account.accountId,
        sessionStore: this.sessionStore,
      });
    if (!targetUserId) {
      throw new Error("Cannot determine which WeChat user should receive the file.");
    }

    const contextTokens = loadPersistedContextTokens(this.config, account.accountId);
    const contextToken = String(contextTokens[targetUserId] || "").trim();
    if (!contextToken) {
      throw new Error(`Cannot find a context token for user ${targetUserId}. Let this user talk to the bot once first.`);
    }

    const requestedPath = normalizeText(filePath);
    if (!requestedPath) {
      throw new Error("Missing file path to send.");
    }

    // Containment + denylist + size. Returns a symlink-resolved real path, so
    // everything below operates on the file that will actually be read.
    const verdict = evaluateSendableFile({
      resolvedPath: path.resolve(requestedPath),
      allowedRoots: collectAllowedSendRoots({ config: this.config, sessionStore: this.sessionStore }),
      maxBytes: this.config?.channelFileMaxBytes,
    });
    if (!verdict.ok) {
      const error = new Error(`Refusing to send file: ${verdict.detail}`);
      error.code = "CHANNEL_FILE_REFUSED";
      error.reason = verdict.reason;
      throw error;
    }
    const resolvedPath = verdict.realPath;

    await this.channelAdapter.sendTyping({
      userId: targetUserId,
      status: 1,
      contextToken,
    }).catch(() => {});
    await this.channelAdapter.sendFile({
      userId: targetUserId,
      filePath: resolvedPath,
      contextToken,
    });
    await this.channelAdapter.sendTyping({
      userId: targetUserId,
      status: 0,
      contextToken,
    }).catch(() => {});
    return { userId: targetUserId, filePath: resolvedPath, sizeBytes: verdict.sizeBytes };
  }
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { ChannelFileService };
