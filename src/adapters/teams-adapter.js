/**
 * Phoenix Echo Gateway - Teams Adapter
 *
 * Wraps Microsoft Bot Framework for Teams channel integration.
 * Single instance serves both message routing and Express route handling.
 */

import { BotFrameworkAdapter, TeamsInfo } from 'botbuilder';
import { getDefaultLogger } from '../logger.js';

const logger = getDefaultLogger();

const lookUpMember = (context) => TeamsInfo.getMember(context, context.activity.from?.id);

/**
 * Null when the sender is a member of our own tenant. Otherwise the reason, and the sender gets no staff powers.
 * Microsoft signs the activity, so its tenant can be trusted. That is the tenant of the chat, though: guests and
 * people from other companies can be in it, so the person is looked up as well.
 */
export async function teamsStaffProblem(context, tenantId, getMember = lookUpMember) {
  const id = (value) => String(value || '').trim().toLowerCase();
  const ours = id(tenantId);
  if (!ours) return 'PHOENIX_TEAMS_APP_TENANT_ID is not set';
  const { activity } = context;
  if (activity.channelId !== 'msteams') return 'the message did not come from Microsoft Teams';
  const named = [activity.conversation?.tenantId, activity.channelData?.tenant?.id].map(id).filter(Boolean);
  if (named.length === 0 || named.some((tenant) => tenant !== ours)) return 'the chat is not in our tenant';
  try {
    const member = await getMember(context);
    if (id(member?.tenantId) !== ours) return 'the person is not in our tenant';
    if (id(member.userRole) !== 'user') return 'the person is a guest or has no account in our tenant';
  } catch (error) {
    return `the person could not be looked up (${error.name})`;
  }
  return null;
}

export class TeamsAdapter {
  /** `tenantId` gives our tenant from the current settings. */
  constructor(config, messageHandler, { tenantId = () => config.appTenantId, getMember = lookUpMember } = {}) {
    this.config = config;
    this.messageHandler = messageHandler;
    this.tenantId = tenantId;
    this.getMember = getMember;

    this.adapter = new BotFrameworkAdapter({
      appId: config.appId || '',
      appPassword: config.appPassword || ''
    });

    this.adapter.onTurnError = async (context, error) => {
      logger.error('Teams adapter turn error', { error: error.message });
      try {
        await context.sendActivity('Sorry, an error occurred processing your message.');
      } catch (sendError) {
        logger.error('Failed to send error response to Teams', { error: sendError.message });
      }
    };

    logger.info('TeamsAdapter initialized', { appId: config.appId || '(not set)' });
    if (!String(tenantId() || '').trim()) {
      logger.error('NOBODY ON TEAMS GETS THE STAFF ASSISTANT: PHOENIX_TEAMS_APP_TENANT_ID is not set');
    }
  }

  createRouteHandler() {
    return async (req, res) => {
      // It has answered already when it throws, for a request that Microsoft did not sign for example.
      try {
        await this.adapter.processActivity(req, res, async (context) => {
          if (context.activity.type === 'message') {
            const staffProblem = await teamsStaffProblem(context, this.tenantId(), this.getMember);
            if (staffProblem) logger.warn('Teams message without staff access', { reason: staffProblem });
            const message = {
              staffProblem,
              messageId: context.activity.id || '',
              text: context.activity.text || '',
              fromName: context.activity.from?.name || 'Unknown',
              fromId: context.activity.from?.id || '',
              conversationId: context.activity.conversation?.id || '',
              reply: async (text) => {
                await context.sendActivity(text);
              }
            };

            try {
              await this.messageHandler(message);
            } catch (error) {
              logger.error('Teams message handler error', { error: error.message });
              await context.sendActivity('An error occurred. Please try again.');
            }
          }
        });
      } catch (error) {
        // The first line only: the rest is a stack.
        logger.warn('Teams request refused', { error: String(error.message).split('\n')[0] });
        if (!res.headersSent && !res.writableEnded) res.status?.(500).end();
      }
    };
  }

  async sendMessage(conversationId, message) {
    logger.warn('Teams proactive messaging requires stored conversation references', {
      conversationId
    });
  }

  isReady() {
    return !!(this.config.appId && this.config.appPassword);
  }

  async cleanup() {
    logger.info('TeamsAdapter cleanup complete');
  }
}
