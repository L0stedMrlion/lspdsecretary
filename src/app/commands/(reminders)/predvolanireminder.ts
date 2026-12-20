import type { CommandMetadata } from "commandkit";
import {
	SlashCommandBuilder,
	ChatInputCommandInteraction,
	MessageFlags,
} from 'discord.js';
import {
	isReminderEnabled,
	enableReminder,
	disableReminder,
} from "../../../services/reminderStore";

interface CommandRunParams {
	interaction: ChatInputCommandInteraction;
}

export const command = new SlashCommandBuilder()
	.setName('predvolanireminder')
	.setDescription('Přepne osobní připomínky předvolání 15 minut před termínem')
	.toJSON();

export const chatInput = async ({ interaction }: CommandRunParams): Promise<void> => {
	const userId = interaction.user.id;

	if (isReminderEnabled(userId)) {
		disableReminder(userId);
		await interaction.reply({
			content: '🔕 Osobní připomínky předvolání byly **vypnuty**.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	enableReminder(userId);
	await interaction.reply({
		content: '🔔 Osobní připomínky předvolání byly **zapnuty**. DM obdržíte 15 minut před termínem.',
		flags: MessageFlags.Ephemeral,
	});
};

export const metadata: CommandMetadata = {};
