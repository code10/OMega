export interface ConnectorPreset {
  id: string;
  name: string;
  category: 'email' | 'calendar' | 'messaging' | 'notes' | 'dev';
  description: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  requiredEnv: string[];
  setupHint: string;
}

export const CONNECTOR_PRESETS: ConnectorPreset[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    category: 'email',
    description: 'Read, search, draft, and send Gmail messages via MCP.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@gongrzhe/server-gmail-autoauth-mcp'],
    requiredEnv: [],
    setupHint: 'Run once to complete Google OAuth flow, or use built-in draft_email / send_email with SMTP_HOST, SMTP_USER, SMTP_PASS.'
  },
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    category: 'calendar',
    description: 'List, create, and update Google Calendar events.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@cocal/google-calendar-mcp'],
    requiredEnv: ['GOOGLE_OAUTH_CREDENTIALS'],
    setupHint: 'Set GOOGLE_OAUTH_CREDENTIALS to your Google OAuth client JSON path, or use built-in create_calendar_event (.ics).'
  },
  {
    id: 'slack',
    name: 'Slack',
    category: 'messaging',
    description: 'Read channels, search messages, and post updates to Slack.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    requiredEnv: ['SLACK_BOT_TOKEN', 'SLACK_TEAM_ID'],
    setupHint: 'Create a Slack App with Bot Token Scopes and export SLACK_BOT_TOKEN and SLACK_TEAM_ID.'
  },
  {
    id: 'discord',
    name: 'Discord',
    category: 'messaging',
    description: 'Send messages and read channels in Discord servers.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-discord'],
    requiredEnv: ['DISCORD_TOKEN'],
    setupHint: 'Create a Discord Bot token in the Discord Developer Portal and set DISCORD_TOKEN.'
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'notes',
    description: 'Search, read, create, and update Notion pages and databases.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@notionhq/notion-mcp-server'],
    requiredEnv: ['OPENAPI_MCP_HEADERS'],
    setupHint: 'Create a Notion internal integration token and configure OPENAPI_MCP_HEADERS.'
  },
  {
    id: 'github',
    name: 'GitHub',
    category: 'dev',
    description: 'Manage GitHub issues, pull requests, branches, and repository search.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    requiredEnv: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    setupHint: 'Generate a GitHub Personal Access Token and export GITHUB_PERSONAL_ACCESS_TOKEN.'
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'dev',
    description: 'Create, search, and update Linear issues and project cycles.',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    requiredEnv: ['LINEAR_API_KEY'],
    setupHint: 'Create a Linear API key and add it to your headers or environment.'
  }
];

export function listConnectorPresets(category?: string): ConnectorPreset[] {
  if (!category || category === 'all') return [...CONNECTOR_PRESETS];
  const cat = category.trim().toLowerCase();
  return CONNECTOR_PRESETS.filter((p) => p.category === cat);
}

export function getConnectorPreset(id: string): ConnectorPreset | null {
  const key = String(id || '').trim().toLowerCase();
  return CONNECTOR_PRESETS.find((p) => p.id === key) || null;
}

export function buildMcpConfigSnippet(id: string): Record<string, any> | null {
  const preset = getConnectorPreset(id);
  if (!preset) return null;
  if (preset.transport === 'http') {
    return {
      mcpServers: {
        [preset.id]: {
          url: preset.url,
          transport: 'http'
        }
      }
    };
  }
  return {
    mcpServers: {
      [preset.id]: {
        command: preset.command,
        args: preset.args || [],
        ...(preset.requiredEnv.length > 0
          ? { env: Object.fromEntries(preset.requiredEnv.map((k) => [k, `\${${k}}`])) }
          : {})
      }
    }
  };
}
