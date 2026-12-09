import type { CommandMetadata } from 'commandkit';
import {
  MessageFlags, SlashCommandBuilder, type AutocompleteInteraction,
  type ChatInputCommandInteraction, type Client,
} from 'discord.js';
import { LSPD_GUILD_ID } from '../../../config/constants';
const PREDVOLANI_CHANNEL_ID = '1350544990576574654';
import {
  cancelOwnUpcomingPredvolani, cleanLspdNickname, czechDate,
  getOwnActivePredvolani, listOwnActivePredvolani,
} from '../../../services/predvolaniDb';
import { cancelRemindersForPredvolani } from '../../../services/predvolaniReminderStore';

export const command = new SlashCommandBuilder()
  .setName('zrusitpredvolani')
  .setDescription('Cancel an active LSPD summons that you issued')
  .addStringOption((option) => option
    .setName('predvolani')
    .setDescription('Select the summons to cancel by recipient name and appointment time')
    .setRequired(true)
    .setAutocomplete(true))
  .toJSON();

async function choices(interaction: AutocompleteInteraction): Promise<void> {
  try {
    const entries = await listOwnActivePredvolani(interaction.user.id);
    const guild = interaction.client.guilds.cache.get(LSPD_GUILD_ID);
    const cachedNames = new Map<string, string>();
    for (const entry of entries) {
      const member = guild?.members.cache.get(entry.discord_id);
      cachedNames.set(entry.discord_id, cleanLspdNickname(
        member?.nickname ?? member?.displayName ?? entry.guild_nickname,
      ));
    }

    const formatLabel = (entry: (typeof entries)[number]) =>
      `${cachedNames.get(entry.discord_id)} - ${czechDate(entry.event_date)} ${entry.event_time.slice(0, 5)}`;
    const query = interaction.options.getFocused().trim().toLocaleLowerCase('cs-CZ');
    const matches = entries.filter((entry) =>
      !query || formatLabel(entry).toLocaleLowerCase('cs-CZ').includes(query)
    ).slice(0, 25);

    if (guild && matches.length > 0) {
      await Promise.race([
        Promise.allSettled([...new Set(matches.map((m) => m.discord_id))]
          .slice(0, 12).map(async (id) => {
            const member = await guild.members.fetch(id);
            cachedNames.set(id, cleanLspdNickname(member.nickname ?? member.displayName));
          })),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ]);
    }

    await interaction.respond(matches.map((entry) => ({
      name: formatLabel(entry).slice(0, 100),
      value: String(entry.id),
    })));
  } catch (error) {
    console.error('[zrusitpredvolani] autocomplete failed:', error);
    if (!interaction.responded) await interaction.respond([]).catch(() => undefined);
  }
}

export const autocomplete = async ({ interaction }: { interaction: AutocompleteInteraction }) => {
  await choices(interaction);
};

export const chatInput = async ({ interaction, client }: {
  interaction: ChatInputCommandInteraction;
  client: Client;
}): Promise<void> => {
  if (!interaction.guildId) {
    await interaction.reply({
      content: '❌ Tento příkaz lze použít pouze na Discord serveru.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const raw = interaction.options.getString('predvolani') ?? interaction.options.getString('user');
  const id = Number(raw);
  if (!raw || !/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(id) || id <= 0) {
    await interaction.editReply({ content: '❌ Vyberte předvolání z nabídky.' });
    return;
  }

  try {
    const entry = await getOwnActivePredvolani(id, interaction.user.id);
    if (!entry) {
      await interaction.editReply({
        content: '❌ Předvolání již proběhlo, bylo zrušeno nebo jste ho nevytvořili vy.',
      });
      return;
    }

    const cancelled = await cancelOwnUpcomingPredvolani(id, interaction.user.id);
    if (!cancelled) {
      await interaction.editReply({ content: '❌ Předvolání již proběhlo, bylo zrušeno nebo není vaše.' });
      return;
    }

    try {
      cancelRemindersForPredvolani(id);
    } catch (error) {
      console.error(`[zrusitpredvolani] Unable to remove reminder for ${id}:`, error);
    }

    const guild = client.guilds.cache.get(LSPD_GUILD_ID);
    const member = await guild?.members.fetch(entry.discord_id).catch(() => null);
    const name = cleanLspdNickname(member?.nickname ?? member?.displayName ?? entry.guild_nickname);
    let channelEdited = false;
    let dmEdited = false;
    try {
      const channel = await client.channels.fetch(PREDVOLANI_CHANNEL_ID);
      if (channel && 'messages' in channel && entry.channel_message_id) {
        channelEdited = await editSummonsMessage(channel, entry.channel_message_id);
      }
    } catch (error) {
      console.error(`[zrusitpredvolani] Channel message edit failed for ${id}:`, error);
    }
    try {
      const user = await client.users.fetch(entry.discord_id);
      const dmChannel = await user.createDM();
      if (entry.dm_message_id) {
        dmEdited = await editSummonsMessage(dmChannel, entry.dm_message_id);
      }
      await user.send({
        content: `# 👮 LSPD Předvolání

## ❌ Předvolání bylo zrušeno.

Vaše předvolání na **${czechDate(entry.event_date)} v ${entry.event_time.slice(0, 5)}** bylo zrušeno. K uvedenému termínu se již nemusíte dostavit.

👮 **Los Santos Police Department**`,
      });
    } catch (error) {
      console.warn(`[zrusitpredvolani] DM cancellation notice failed for ${entry.discord_id}:`, error);
    }

    await interaction.editReply({
      content: `✅ Předvolání **${name} - ${czechDate(entry.event_date)} ${entry.event_time.slice(0, 5)}** bylo zrušeno. ` +
        `Původní zprávy: kanál ${channelEdited ? 'upraven' : 'nenalezen/nepodařilo se upravit'}, ` +
        `DM ${dmEdited ? 'upraveno' : 'nenalezeno/nepodařilo se upravit'}.`,
    });
  } catch (error) {
    console.error('[zrusitpredvolani] cancellation failed:', error);
    await interaction.editReply({
      content: '❌ Zrušení se nezdařilo. Zkontrolujte připojení k databázi.',
    });
  }
};

async function editSummonsMessage(channel: any, messageId: string): Promise<boolean> {
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (!message) return false;
  const components = message.components.map((component: any) => component.toJSON());
  let changed = false;
  const updateTextDisplays = (items: any[]): void => {
    for (const item of items) {
      if (item.type === 10 && typeof item.content === 'string') {
        if (item.content.includes('Předvolání bylo zrušeno.')) return;
        const originalLines = item.content.split('\n')
          .filter((line: string) => !/^#\s*👮?\s*LSPD Předvolání\s*$/i.test(line.trim()));
        const originalBody = originalLines
          .map((line: string) => line ? `~~${line.replace(/~~/g, '')}~~` : line)
          .join('\n');
        item.content = `# 👮 LSPD Předvolání

## ❌ Předvolání bylo zrušeno.` + (originalBody ? `\n\n${originalBody}` : '');
        changed = true;
      }
      if (Array.isArray(item.components)) updateTextDisplays(item.components);
    }
  };
  updateTextDisplays(components);
  if (!changed) return false;
  await message.edit({ components });
  return true;
}

export const metadata: CommandMetadata = {};
