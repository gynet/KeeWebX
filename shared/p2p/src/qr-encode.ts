import qr from 'qrcode-generator';

function invitationCode(invite: string) {
    const image = qr(0, 'M');
    // The generator's byte mode takes one byte per character.
    image.addData(String.fromCharCode(...new TextEncoder().encode(invite)));
    image.make();
    return image;
}

export function invitationImage(invite: string) {
    return invite ? invitationCode(invite).createDataURL(7) : '';
}

/** Two square modules per terminal cell, with a four-module quiet zone. */
export function invitationTerminal(invite: string): string {
    if (!invite) return '';
    const image = invitationCode(invite);
    const size = image.getModuleCount();
    const margin = 4;
    const dark = (row: number, col: number) =>
        row >= 0 && row < size && col >= 0 && col < size && image.isDark(row, col);
    const lines: string[] = [];
    for (let row = -margin; row < size + margin; row += 2) {
        let line = '';
        for (let col = -margin; col < size + margin; col++) {
            const upper = dark(row, col), lower = dark(row + 1, col);
            line += upper ? (lower ? '█' : '▀') : (lower ? '▄' : ' ');
        }
        // Force dark modules on a light background on either terminal theme.
        lines.push(`\x1b[30;107m${line}\x1b[0m`);
    }
    return lines.join('\n');
}
