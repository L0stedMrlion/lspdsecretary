import type { Interaction } from 'discord.js';
import { handleBeanBagInteraction } from '../../../services/beanBagReview';

export default async function (interaction: Interaction) {
  await handleBeanBagInteraction(interaction);
}
