import type { CommandMetadata } from 'commandkit';
import {
  MessageFlags,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Client,
} from 'discord.js';
import {
  cleanLspdNickname,
  czechDate,
  getOwnActivePredvolani,
  listOwnActivePredvolani,
  pragueSqlDateTime,
  updateOwnPredvolaniTime,
} from '../../../services/predvolaniDb';
import {
  moveRemindersForPredvolani,
} from '../../../services/predvolaniReminderStore';
import { scheduleReminderForPredvolani, parseTimeToDate } from './predvolani';

const PREDVOLANI_CHANNEL_ID = '1350544990576574654';

export const command = new SlashCommandBuilder()
  .setName('presunoutpredvolani')
  .setDescription('Reschedule one of your upcoming LSPD summons')
  .addStringOption((option) => option
    .setName('predvolani')
    .setDescription('Choose one of your upcoming summons')
    .setRequired(true)
    .setAutocomplete(true))
  .addStringOption((option) => option
    .setName('new_time')
    .setDescription('New appointment date and time (e.g. 17:00, tomorrow 17:00, 13.11.2026 17:00)')
    .setRequired(true))
  .toJSON();

export const autocomplete = async ({ interaction }: { interaction: AutocompleteInteraction }): Promise<void> => {
  try {
    const entries = await listOwnActivePredvolani(interaction.user.id);
    const guild = interaction.client.guilds.cache.get('1348336228411375729');
    const names = new Map<string, string>();
    for (const entry of entries) {
      const member = guild?.members.cache.get(entry.discord_id);
      names.set(entry.discord_id, cleanLspdNickname(member?.nickname ?? member?.displayName ?? entry.guild_nickname));
    }
    const label = (entry: (typeof entries)[number]) =>
      `${names.get(entry.discord_id)} - ${czechDate(entry.event_date)} ${entry.event_time.slice(0, 5)}`;
    const query = interaction.options.getFocused().trim().toLocaleLowerCase('cs-CZ');
    const matches = entries.filter((entry) => !query || label(entry).toLocaleLowerCase('cs-CZ').includes(query)).slice(0, 25);
    await interaction.respond(matches.map((entry) => ({ name: label(entry).slice(0, 100), value: String(entry.id) })));
  } catch (error) {
    console.error('[presunoutpredvolani] autocomplete failed:', error);
    if (!interaction.responded) await interaction.respond([]).catch(() => undefined);
  }
};

export const chatInput = async ({ interaction, client }: {
  interaction: ChatInputCommandInteraction;
  client: Client;
}): Promise<void> => {
  if (!interaction.guildId) {
    await interaction.reply({ content: '❌ Tento příkaz lze použít pouze na Discord serveru.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const rawId = interaction.options.getString('predvolani', true);
  const id = Number(rawId);
  const inputTime = interaction.options.getString('new_time', true);
  if (!/^\d{1,15}$/.test(rawId) || !Number.isSafeInteger(id) || id <= 0) {
    await interaction.editReply({ content: '❌ Vyberte předvolání z nabídky.' });
    return;
  }

  const newDate = parseTimeToDate(inputTime);
  if (!newDate || !Number.isFinite(newDate.getTime()) || newDate.getTime() <= Date.now()) {
    await interaction.editReply({ content: '❌ Neplatný nebo již uplynulý termín. Zadejte například `17:00`, `zítra 17:00` nebo `13.11.2026 17:00`.' });
    return;
  }

  try {
    const entry = await getOwnActivePredvolani(id, interaction.user.id);
    if (!entry) {
      await interaction.editReply({ content: '❌ Toto předvolání již proběhlo, bylo zrušeno nebo jste ho nevystavili vy.' });
      return;
    }

    const { eventDate, eventTime } = pragueSqlDateTime(newDate);
    if (entry.event_date === eventDate && entry.event_time.slice(0, 5) === eventTime) {
      await interaction.editReply({ content: 'ℹ️ Předvolání již má tento termín.' });
      return;
    }
    const newTimeLabel = `${czechDate(eventDate)} ${eventTime}`;
    const updated = await updateOwnPredvolaniTime(id, interaction.user.id, eventDate, eventTime);
    if (!updated) {
      await interaction.editReply({ content: '❌ Předvolání již není možné přesunout. Zkontrolujte, zda je stále budoucí a aktivní.' });
      return;
    }

    let channelUpdated = false;
    let originalDmUpdated = false;
    try {
      const channel = await client.channels.fetch(PREDVOLANI_CHANNEL_ID);
      if (channel && 'messages' in channel && entry.channel_message_id) {
        channelUpdated = await editSummonsMessage(channel, entry.channel_message_id, newTimeLabel);
      }
    } catch (error) {
      console.error(`[presunoutpredvolani] Channel message edit failed for ${id}:`, error);
    }

    const targetUser = await client.users.fetch(entry.discord_id);
    try {
      const dmChannel = await targetUser.createDM();
      if (entry.dm_message_id) {
        originalDmUpdated = await editSummonsMessage(dmChannel, entry.dm_message_id, newTimeLabel);
      }
    } catch (error) {
      console.error(`[presunoutpredvolani] Original DM edit failed for ${entry.discord_id}:`, error);
    }

    const movedReminders = moveRemindersForPredvolani(id, newDate.getTime(), eventTime);
    for (const reminder of movedReminders) {
      try {
        const reminderRecipient = await client.users.fetch(reminder.recipientId);
        scheduleReminderForPredvolani(
          reminderRecipient,
          reminder.reminderUserId,
          eventTime,
          reminder.kancelar,
          client,
          reminder.isIssuer,
          reminder.id,
          newDate,
          id,
        );
      } catch (error) {
        console.error(`[presunoutpredvolani] Reminder reschedule failed for ${reminder.id}:`, error);
      }
    }

    await targetUser.send({
      content: \`# 👮 LSPD Předvolání

## 📅 TERMÍN PŘEDVOLÁNÍ BYL ZMĚNĚN

> ### 🗓️ NOVÝ TERMÍN
> **\${newTimeLabel}**

Původní termín již neplatí. Dostavte se prosím v novém uvedeném termínu.

👮 **Los Santos Police Department**\`
    }).catch((error) => console.error(`[presunoutpredvolani] Reschedule notice DM failed for ${entry.discord_id}:`, error));

    const guild = client.guilds.cache.get('1348336228411375729');
    const member = await guild?.members.fetch(entry.discord_id).catch(() => null);
    const name = cleanLspdNickname(member?.nickname ?? member?.displayName ?? entry.guild_nickname);
    await interaction.editReply({
      content: `✅ Předvolání pro **${name}** bylo přesunuto na **${newTimeLabel}**. Zprávy: kanál ${channelUpdated ? 'upraven' : 'neupraven'}, původní DM ${originalDmUpdated ? 'upraveno' : 'neupraveno'}. ${movedReminders.length > 0 ? '🔔 Remindery byly přesunuty.' : 'ℹ️ K tomuto předvolání nebyl uložen žádný reminder.'}`,
    });
  } catch (error) {
    console.error('[presunoutpredvolani] reschedule failed:', error);
    await interaction.editReply({ content: '❌ Předvolání se nepodařilo přesunout. Zkontrolujte databázi a log bota.' });
  }
};

async function editSummonsMessage(channel: any, messageId: string, newTimeLabel: string): Promise<boolean> {
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (!message) return false;
  const components = message.components.map((component: any) => component.toJSON());
  let changed = false;
  const updateTextDisplays = (items: any[]): void => {
    for (const item of items) {
      if (item.type === 10 && typeof item.content === 'string') {
        if (item.content.includes('PŘEDVOLÁNÍ ZRUŠENO')) return;
        let content = item.content.replace(
          /(dostavil\\/a v )\\*\\*[^*]+\\*\\*/,
          '$1**' + newTimeLabel + '**',
        );
        const notice = '\\n\\n---\\n## 📅 ZMĚNA TERMÍNU PŘEDVOLÁNÍ\\n> ### 🗓️ NOVÝ TERMÍN\\n> **' + newTimeLabel + '**\\n>\\n> Původní termín již neplatí. Řiďte se výhradně novým termínem.';
        const noticePattern = /\\n\\n---\\n## 📅 ZMĚNA TERMÍNU PŘEDVOLÁNÍ[\\s\\S]*?(?=\\n\\n(?:\\*\\*Fr\\.?:|$))/;
        if (noticePattern.test(content)) {
          content = content.replace(noticePattern, notice);
        } else {
          content = content.replace(/(## 👮 LSPD Předvolání)/, '$1' + notice);
        }
        item.content = content;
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
