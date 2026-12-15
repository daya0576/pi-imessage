import { type ConversationId, defineExtension, defineTool, type TaskId } from "@earendil-works/pi-durable";
import { Type } from "typebox";

export function messageExtension(messaging: {
	owner(id: ConversationId): Promise<string>;
	send(input: {
		chatGuid: string;
		requestId: string;
		text?: string;
		filePath?: string;
		taskId?: TaskId;
	}): Promise<unknown>;
}) {
	return defineExtension({
		name: "messaging",
		tools: [
			defineTool({
				name: "send_message",
				description:
					"Send text and/or a local file to this chat now, or to another chat by chatGuid. Returns the send receipt; retrying parts are queued for automatic resend when transport recovers, while unknown parts may have been sent and must not be repeated blindly.",
				parameters: Type.Object({
					text: Type.Optional(Type.String()),
					filePath: Type.Optional(Type.String()),
					chatGuid: Type.Optional(Type.String()),
				}),
				replay: "safe",
				async execute(args, api, context) {
					const chatGuid = args.chatGuid ?? (await messaging.owner(api.conversationId));
					context.abortSignal?.throwIfAborted();
					const receipt = await messaging.send({
						chatGuid,
						requestId: `message:${api.taskId}`,
						text: args.text,
						filePath: args.filePath,
						taskId: api.taskId,
					});
					return { output: [{ type: "text", text: JSON.stringify(receipt) }] };
				},
			}),
		],
	});
}
