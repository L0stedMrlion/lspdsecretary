import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Interaction,
  type ModalSubmitInteraction,
  type Client,
} from 'discord.js';
import {
  beanBagConfig,
  claimBeanBagCase,
  getBeanBagCase,
  releaseBeanBagCase,
  resolveBeanBagCase,
  isBeanBagCaseNotificationComplete,
  markBeanBagCaseNotificationComplete,
  type BeanBagResponse,
} from './beanBagReviewDb';

const ACTION_PREFIX = 'beanbag';
const MAX_COMPONENT_TEXT = 3900;

function safeText(value: string): string {
  return value.replace(/<@/g, '<@\\u200b').replace(/<#/g, '<#\\u200b').slice(0, 4000);
}

function responseFromJson(value: string): BeanBagResponse {
  return JSON.parse(value) as BeanBagResponse;
}

function statusLabel(status: string): string {
  if (status === 'in_progress') return '🔵 V řešení';
  if (status === 'resolved') return '✅ Vyřešeno';
  return '🟡 Čeká na převzetí';
}

function panel(id: number, response: BeanBagResponse, status: string, assignedTo: string | null, resolvedBy: string | null) {
  const box = new ContainerBuilder().setAccentColor(status === 'resolved' ? 0x16a34a : status === 'in_progress' ? 0x2563eb : 0xeab308);
  box.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '# 🟠 Bean Bag Shotgun – vyhodnocení\n' +
    '**Případ:** BB-' + String(id).padStart(6, '0') + '\n' +
    '**Stav:** ' + statusLabel(status) + '\n' +
    '**Odesláno:** ' + safeText(response.submittedAt),
  ));

  const answerLines = response.answers.map((answer, index) =>
    '**' + (index + 1) + '. ' + safeText(answer.question) + '**\n' + (safeText(answer.answer || 'Bez odpovědi')),
  );
  let current = '';
  for (const line of answerLines) {
    if ((current + '\n\n' + line).length > MAX_COMPONENT_TEXT && current) {
      box.addSeparatorComponents(new SeparatorBuilder());
      box.addTextDisplayComponents(new TextDisplayBuilder().setContent(current));
      current = '';
    }
    current += (current ? '\n\n' : '') + line;
  }
  if (current) {
    box.addSeparatorComponents(new SeparatorBuilder());
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent(current));
  }

  box.addSeparatorComponents(new SeparatorBuilder());
  if (status === 'in_progress' && assignedTo) {
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent('**Řeší:** <@' + assignedTo + '>'));
  }
  if (status === 'resolved' && resolvedBy) {
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent('**Vyřešil:** <@' + resolvedBy + '>'));
  }

  const claim = new ButtonBuilder().setCustomId(ACTION_PREFIX + ':' + id + ':claim').setLabel('Převzít řešení').setStyle(ButtonStyle.Success).setDisabled(status !== 'pending');
  const resolve = new ButtonBuilder().setCustomId(ACTION_PREFIX + ':' + id + ':resolve').setLabel('Vyřešeno').setStyle(ButtonStyle.Primary).setDisabled(status !== 'in_progress');
  const release = new ButtonBuilder().setCustomId(ACTION_PREFIX + ':' + id + ':release').setLabel('Vzdát se řešení').setStyle(ButtonStyle.Danger).setDisabled(status !== 'in_progress');
  box.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(claim, resolve, release));
  return { flags: MessageFlags.IsComponentsV2 as const, components: [box], allowedMentions: { parse: [] as never[] } };
}

function releaseModal(id: number) {
  const reason = new TextInputBuilder()
    .setCustomId('reason')
    .setLabel('Důvod vzdání se řešení')
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(5)
    .setMaxLength(1000)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(ACTION_PREFIX + ':' + id + ':release_reason')
    .setTitle('Vzdát se řešení')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reason));
}

async function authorized(client: Client, guildId: string | null, userId: string): Promise<boolean> {
  if (guildId && guildId !== beanBagConfig.guildId) return false;
  const guild = await client.guilds.fetch(beanBagConfig.guildId).catch(() => null);
  if (!guild) return false;
  const member = await guild.members.fetch(userId).catch(() => null);
  return !!member?.roles.cache.has(beanBagConfig.officerRoleId);
}

async function redraw(client: Client, id: number, interaction?: ButtonInteraction | ModalSubmitInteraction) {
  const record = await getBeanBagCase(id);
  if (!record) return;
  const response = responseFromJson(record.response_json);
  const channel = await client.channels.fetch(record.log_channel_id || beanBagConfig.logChannelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !('messages' in channel)) return;
  const messageId = record.log_message_id || (interaction && 'message' in interaction ? interaction.message?.id ?? null : null);
  if (!messageId) return;
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (message) await message.edit(panel(id, response, record.status, record.assigned_to, record.resolved_by));
}

async function reply(interaction: ButtonInteraction | ModalSubmitInteraction, content: string) {
  const flags = MessageFlags.Ephemeral;
  if (interaction.deferred || interaction.replied) await interaction.followUp({ content, flags });
  else await interaction.reply({ content, flags });
}

export async function publishBeanBagCase(client: Client, response: BeanBagResponse): Promise<number> {
  const { createBeanBagCase, getBeanBagCaseByResponseId, saveBeanBagLogMessage } = await import('./beanBagReviewDb');
  const result = await createBeanBagCase(response);
  const existing = await getBeanBagCaseByResponseId(response.responseId);
  if (!result.created && existing?.log_message_id && await isBeanBagCaseNotificationComplete(result.id)) return result.id;

  const guild = await client.guilds.fetch(beanBagConfig.guildId);
  const role = await guild.roles.fetch(beanBagConfig.officerRoleId);
  if (!role) throw new Error('Bean Bag officer role not found');
  const channel = await guild.channels.fetch(beanBagConfig.logChannelId);
  if (!channel || !channel.isTextBased() || !channel.isSendable()) {
    throw new Error('Bean Bag review log channel is not sendable');
  }

  const message = await channel.send(panel(result.id, response, 'pending', null, null));
  await saveBeanBagLogMessage(result.id, channel.id, message.id);

  const members = await guild.members.fetch();
  const recipients = members.filter(member => member.roles.cache.has(beanBagConfig.officerRoleId));
  const addBeanBagDmDelivery = (await import('./beanBagReviewDb')).addBeanBagDmDelivery;
  const deliveries = await Promise.allSettled([...recipients.values()].map(async member => {
    try {
      const dm = await member.send({
        flags: MessageFlags.IsComponentsV2,
        components: [new ContainerBuilder().setAccentColor(0xeab308).addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            '# 🚨 Nové vyhodnocení Bean Bag Shotgun\\n' +
            '**Případ:** BB-' + String(result.id).padStart(6, '0') + '\\n' +
            'Nový případ čeká na převzetí. [Otevřít případ](https://discord.com/channels/' + beanBagConfig.guildId + '/' + channel.id + '/' + message.id + ')',
          ),
        )],
      });
      await addBeanBagDmDelivery(result.id, member.id, dm.channelId, dm.id, null);
    } catch (error) {
      await addBeanBagDmDelivery(result.id, member.id, null, null, error instanceof Error ? error.message : 'Unknown DM error');
    }
  }));
  const rejectedTasks = deliveries.filter(delivery => delivery.status === 'rejected').length;
  if (rejectedTasks) console.error('[BeanBag] Unexpected DM delivery task failures:', rejectedTasks);
  await markBeanBagCaseNotificationComplete(result.id);
  return result.id;
}

export async function handleBeanBagInteraction(interaction: Interaction): Promise<void> {
  if (!interaction.isButton() && !interaction.isModalSubmit()) return;
  if (!interaction.customId.startsWith(ACTION_PREFIX + ':')) return;
  const [, idText, action] = interaction.customId.split(':');
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1) {
    await reply(interaction, 'Neplatný případ!');
    return;
  }

  if (!await authorized(interaction.client, interaction.guildId, interaction.user.id)) {
    await reply(interaction, 'Nemáte oprávnění k této akci!');
    return;
  }

  if (action === 'release' && interaction.isButton()) {
    await interaction.showModal(releaseModal(id));
    return;
  }

  if (interaction.isModalSubmit() && action === 'release_reason') {
    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (reason.length < 5 || reason.length > 1000) {
      await reply(interaction, 'Uveďte konkrétní důvod vzdání se řešení!');
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const released = await releaseBeanBagCase(id, interaction.user.id, reason);
    if (!released) {
      await reply(interaction, 'Případ již neřešíte nebo byl mezitím změněn!');
      return;
    }
    await redraw(interaction.client, id, interaction);
    await reply(interaction, 'Případ byl uvolněn zpět do společného log kanálu!');
    return;
  }

  if (!interaction.isButton()) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let changed = false;
  if (action === 'claim') changed = await claimBeanBagCase(id, interaction.user.id);
  if (action === 'resolve') changed = await resolveBeanBagCase(id, interaction.user.id);
  if (!changed) {
    await reply(interaction, 'Případ již není dostupný nebo jej neřešíte!');
    return;
  }
  await redraw(interaction.client, id, interaction);
  await reply(interaction, action === 'claim' ? 'Případ jste převzal/a!' : 'Případ byl označen jako vyřešený!');
}
