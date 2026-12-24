/** Stable labels shared by both SillyTavern prompt builders. */
export function extensionLabel(key) {
    if (key.startsWith('customDepthWI_')) return 'World Info (in-chat)';
    if (/^DEPTH_PROMPT(?:_\d+)?$/.test(key)) return 'Depth Prompt';
    switch (key) {
        case 'PERSONA_DESCRIPTION': return 'Persona Description';
        case '2_floating_prompt': return "Author's Note";
        case '1_memory': return 'Summary';
        case '3_vectors': return 'Chat Vectors';
        case '4_vectors_data_bank': return 'Data Bank';
        case 'chromadb': return 'Smart Context';
        default: return 'Extension Prompt';
    }
}
