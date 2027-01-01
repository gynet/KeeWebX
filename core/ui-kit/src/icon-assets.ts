/// <reference path="./svg.d.ts" />
import type { entryIconName, uiIconName } from './icon-map';
import glyphAppleLogo from '@phosphor-icons/core/assets/regular/apple-logo.svg';
import glyphArchive from '@phosphor-icons/core/assets/regular/archive.svg';
import glyphArrowCircleLeft from '@phosphor-icons/core/assets/regular/arrow-circle-left.svg';
import glyphArrowElbowDownRight from '@phosphor-icons/core/assets/regular/arrow-elbow-down-right.svg';
import glyphArrowLeft from '@phosphor-icons/core/assets/regular/arrow-left.svg';
import glyphArrowRight from '@phosphor-icons/core/assets/regular/arrow-right.svg';
import glyphArrowSquareOut from '@phosphor-icons/core/assets/regular/arrow-square-out.svg';
import glyphArrowsOutSimple from '@phosphor-icons/core/assets/regular/arrows-out-simple.svg';
import glyphArticle from '@phosphor-icons/core/assets/regular/article.svg';
import glyphAt from '@phosphor-icons/core/assets/regular/at.svg';
import glyphBatteryHigh from '@phosphor-icons/core/assets/regular/battery-high.svg';
import glyphBell from '@phosphor-icons/core/assets/regular/bell.svg';
import glyphBookmarkSimple from '@phosphor-icons/core/assets/regular/bookmark-simple.svg';
import glyphBrowser from '@phosphor-icons/core/assets/regular/browser.svg';
import glyphCamera from '@phosphor-icons/core/assets/regular/camera.svg';
import glyphChatCircleText from '@phosphor-icons/core/assets/regular/chat-circle-text.svg';
import glyphCheckSquare from '@phosphor-icons/core/assets/regular/check-square.svg';
import glyphCircle from '@phosphor-icons/core/assets/regular/circle.svg';
import glyphClipboard from '@phosphor-icons/core/assets/regular/clipboard.svg';
import glyphCloudArrowDown from '@phosphor-icons/core/assets/regular/cloud-arrow-down.svg';
import glyphCompass from '@phosphor-icons/core/assets/regular/compass.svg';
import glyphCube from '@phosphor-icons/core/assets/regular/cube.svg';
import glyphCurrencyDollar from '@phosphor-icons/core/assets/regular/currency-dollar.svg';
import glyphDesktop from '@phosphor-icons/core/assets/regular/desktop.svg';
import glyphDetective from '@phosphor-icons/core/assets/regular/detective.svg';
import glyphDotsThreeVertical from '@phosphor-icons/core/assets/regular/dots-three-vertical.svg';
import glyphDownloadSimple from '@phosphor-icons/core/assets/regular/download-simple.svg';
import glyphDropboxLogo from '@phosphor-icons/core/assets/regular/dropbox-logo.svg';
import glyphFileArchive from '@phosphor-icons/core/assets/regular/file-archive.svg';
import glyphFileAudio from '@phosphor-icons/core/assets/regular/file-audio.svg';
import glyphFileCode from '@phosphor-icons/core/assets/regular/file-code.svg';
import glyphFileDoc from '@phosphor-icons/core/assets/regular/file-doc.svg';
import glyphFileHtml from '@phosphor-icons/core/assets/regular/file-html.svg';
import glyphFileImage from '@phosphor-icons/core/assets/regular/file-image.svg';
import glyphFileLock from '@phosphor-icons/core/assets/regular/file-lock.svg';
import glyphFilePdf from '@phosphor-icons/core/assets/regular/file-pdf.svg';
import glyphFilePpt from '@phosphor-icons/core/assets/regular/file-ppt.svg';
import glyphFileText from '@phosphor-icons/core/assets/regular/file-text.svg';
import glyphFileVideo from '@phosphor-icons/core/assets/regular/file-video.svg';
import glyphFileXls from '@phosphor-icons/core/assets/regular/file-xls.svg';
import glyphFingerprint from '@phosphor-icons/core/assets/regular/fingerprint.svg';
import glyphFlagCheckered from '@phosphor-icons/core/assets/regular/flag-checkered.svg';
import glyphFlask from '@phosphor-icons/core/assets/regular/flask.svg';
import glyphForkKnife from '@phosphor-icons/core/assets/regular/fork-knife.svg';
import glyphFunnel from '@phosphor-icons/core/assets/regular/funnel.svg';
import glyphGameController from '@phosphor-icons/core/assets/regular/game-controller.svg';
import glyphGithubLogo from '@phosphor-icons/core/assets/regular/github-logo.svg';
import glyphGoogleChromeLogo from '@phosphor-icons/core/assets/regular/google-chrome-logo.svg';
import glyphGoogleDriveLogo from '@phosphor-icons/core/assets/regular/google-drive-logo.svg';
import glyphImage from '@phosphor-icons/core/assets/regular/image.svg';
import glyphInfo from '@phosphor-icons/core/assets/regular/info.svg';
import glyphKeyboard from '@phosphor-icons/core/assets/regular/keyboard.svg';
import glyphLightning from '@phosphor-icons/core/assets/regular/lightning.svg';
import glyphLink from '@phosphor-icons/core/assets/regular/link.svg';
import glyphLinuxLogo from '@phosphor-icons/core/assets/regular/linux-logo.svg';
import glyphList from '@phosphor-icons/core/assets/regular/list.svg';
import glyphLockSimpleOpen from '@phosphor-icons/core/assets/regular/lock-simple-open.svg';
import glyphMagicWand from '@phosphor-icons/core/assets/regular/magic-wand.svg';
import glyphMapPin from '@phosphor-icons/core/assets/regular/map-pin.svg';
import glyphMinus from '@phosphor-icons/core/assets/regular/minus.svg';
import glyphMinusCircle from '@phosphor-icons/core/assets/regular/minus-circle.svg';
import glyphMoon from '@phosphor-icons/core/assets/regular/moon.svg';
import glyphNewspaper from '@phosphor-icons/core/assets/regular/newspaper.svg';
import glyphPaintBrush from '@phosphor-icons/core/assets/regular/paint-brush.svg';
import glyphPaperPlaneTilt from '@phosphor-icons/core/assets/regular/paper-plane-tilt.svg';
import glyphPaperclip from '@phosphor-icons/core/assets/regular/paperclip.svg';
import glyphPencilSimple from '@phosphor-icons/core/assets/regular/pencil-simple.svg';
import glyphPlay from '@phosphor-icons/core/assets/regular/play.svg';
import glyphPlug from '@phosphor-icons/core/assets/regular/plug.svg';
import glyphPrinter from '@phosphor-icons/core/assets/regular/printer.svg';
import glyphProhibit from '@phosphor-icons/core/assets/regular/prohibit.svg';
import glyphPushPin from '@phosphor-icons/core/assets/regular/push-pin.svg';
import glyphQrCode from '@phosphor-icons/core/assets/regular/qr-code.svg';
import glyphQuestion from '@phosphor-icons/core/assets/regular/question.svg';
import glyphRecord from '@phosphor-icons/core/assets/regular/record.svg';
import glyphSealCheck from '@phosphor-icons/core/assets/regular/seal-check.svg';
import glyphSignature from '@phosphor-icons/core/assets/regular/signature.svg';
import glyphSortAscending from '@phosphor-icons/core/assets/regular/sort-ascending.svg';
import glyphSortDescending from '@phosphor-icons/core/assets/regular/sort-descending.svg';
import glyphSpinner from '@phosphor-icons/core/assets/regular/spinner.svg';
import glyphSquare from '@phosphor-icons/core/assets/regular/square.svg';
import glyphSun from '@phosphor-icons/core/assets/regular/sun.svg';
import glyphTag from '@phosphor-icons/core/assets/regular/tag.svg';
import glyphTarget from '@phosphor-icons/core/assets/regular/target.svg';
import glyphTranslate from '@phosphor-icons/core/assets/regular/translate.svg';
import glyphTray from '@phosphor-icons/core/assets/regular/tray.svg';
import glyphTreeStructure from '@phosphor-icons/core/assets/regular/tree-structure.svg';
import glyphTwitterLogo from '@phosphor-icons/core/assets/regular/twitter-logo.svg';
import glyphUsb from '@phosphor-icons/core/assets/regular/usb.svg';
import glyphUsers from '@phosphor-icons/core/assets/regular/users.svg';
import glyphWarningCircle from '@phosphor-icons/core/assets/regular/warning-circle.svg';
import glyphWindowsLogo from '@phosphor-icons/core/assets/regular/windows-logo.svg';
import glyphWrench from '@phosphor-icons/core/assets/regular/wrench.svg';
import glyphXCircle from '@phosphor-icons/core/assets/regular/x-circle.svg';

type GlyphName = ReturnType<typeof entryIconName> | NonNullable<ReturnType<typeof uiIconName>>;

function outline(path: string, stroke = 1.75) {
    return { path, stroke } as const;
}

// Only statically imported Phosphor assets are passed to the inline SVG renderer.
function phosphor(svg: string) {
    return { markup: svg.slice(svg.indexOf('>') + 1, svg.lastIndexOf('</svg>')) } as const;
}

// Both navigation and vault entries resolve to the same artwork after alias lookup.
export const iconAssets = {
    'apple-logo': phosphor(glyphAppleLogo),
    archive: phosphor(glyphArchive),
    'arrow-circle-left': phosphor(glyphArrowCircleLeft),
    'arrow-elbow-down-right': phosphor(glyphArrowElbowDownRight),
    'arrow-left': phosphor(glyphArrowLeft),
    'arrow-right': phosphor(glyphArrowRight),
    'arrow-square-out': phosphor(glyphArrowSquareOut),
    'arrows-clockwise': outline('M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 14-1l1 4M4 13l1 4a8 8 0 0 0 14-1'),
    'arrows-down-up': outline('M9 5h12M9 10h9M9 15h6M4 4v16M1 17l3 3 3-3'),
    'arrows-left-right': outline('M3 6h15M15 3l3 3-3 3M21 18H6M9 15l-3 3 3 3'),
    'arrows-out-simple': phosphor(glyphArrowsOutSimple),
    article: phosphor(glyphArticle),
    at: phosphor(glyphAt),
    barcode: outline('M3 5v14M7 5v14M12 5v14M15 5v14M21 5v14'),
    'battery-high': phosphor(glyphBatteryHigh),
    bell: phosphor(glyphBell),
    book: outline('M4 5q5-2 8 1 3-3 8-1v14q-5-2-8 1-3-3-8-1ZM12 6v14'),
    'bookmark-simple': phosphor(glyphBookmarkSimple),
    browser: phosphor(glyphBrowser),
    camera: phosphor(glyphCamera),
    'caret-down': outline('M5 9l7 7 7-7'),
    'caret-left': outline('M15 5l-7 7 7 7'),
    'caret-right': outline('M9 5l7 7-7 7'),
    'chat-circle-text': phosphor(glyphChatCircleText),
    check: outline('m4 12 5 5L20 6'),
    'check-square': phosphor(glyphCheckSquare),
    circle: phosphor(glyphCircle),
    clipboard: phosphor(glyphClipboard),
    clock: outline('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2'),
    cloud: outline('M8 19H6a4 4 0 0 1-.5-8A6.7 6.7 0 0 1 18.7 9 5 5 0 0 1 18 19Z'),
    'cloud-arrow-down': phosphor(glyphCloudArrowDown),
    code: outline('M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16'),
    compass: phosphor(glyphCompass),
    copy: outline('M10 9h9q2 0 2 2v8q0 2-2 2h-9q-2 0-2-2v-8q0-2 2-2ZM4 15H3V4q0-1 1-1h11v2'),
    'credit-card': outline('M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM2 10h20M6 15h3'),
    cube: phosphor(glyphCube),
    'currency-dollar': phosphor(glyphCurrencyDollar),
    database: outline('M4 6a8 3.4 0 1 0 16 0 8 3.4 0 1 0-16 0v12a8 3.4 0 1 0 16 0V6M4 12a8 3.4 0 1 0 16 0'),
    desktop: phosphor(glyphDesktop),
    detective: phosphor(glyphDetective),
    'device-mobile': outline('M7 2h10q1 0 1 1v18q0 1-1 1H7q-1 0-1-1V3q0-1 1-1ZM11 18h2'),
    'device-tablet': outline('M6 2h12q2 0 2 2v16q0 2-2 2H6q-2 0-2-2V4q0-2 2-2ZM10 19h4'),
    'dots-three': outline('M5 12h.01M12 12h.01M19 12h.01', 3.2),
    'dots-three-vertical': phosphor(glyphDotsThreeVertical),
    'download-simple': phosphor(glyphDownloadSimple),
    'dropbox-logo': phosphor(glyphDropboxLogo),
    'envelope-simple': outline('M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM3 7l9 6 9-6'),
    eye: outline('M2 12q4-7 10-7t10 7q-4 7-10 7T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'),
    'eye-slash': outline('M3 3l18 18M10 5a12 12 0 0 1 12 7q-1 2-4 5M6 6q-3 2-4 6a13 13 0 0 0 15 6M9 9a4 4 0 0 0 6 6'),
    'file-archive': phosphor(glyphFileArchive),
    'file-audio': phosphor(glyphFileAudio),
    'file-code': phosphor(glyphFileCode),
    'file-doc': phosphor(glyphFileDoc),
    'file-html': phosphor(glyphFileHtml),
    'file-image': phosphor(glyphFileImage),
    'file-lock': phosphor(glyphFileLock),
    'file-pdf': phosphor(glyphFilePdf),
    'file-ppt': phosphor(glyphFilePpt),
    'file-text': phosphor(glyphFileText),
    'file-video': phosphor(glyphFileVideo),
    'file-xls': phosphor(glyphFileXls),
    fingerprint: phosphor(glyphFingerprint),
    'flag-checkered': phosphor(glyphFlagCheckered),
    flask: phosphor(glyphFlask),
    'floppy-disk': outline('M4 3h12l5 5v12q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM7 3v6h9V3M7 21v-7h10v7'),
    folder: outline('M2 7V5q0-2 2-2h5l3 4h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2ZM2 10h20'),
    'folder-open': outline('M3 18V6q0-2 2-2h4l3 3h6q2 0 2 2v1M3 19l3-9h16l-3 10H3Z'),
    'folder-plus': outline('M3 8V5q0-2 2-2h4l3 4h7q2 0 2 2v2M3 20V8M3 20l3-9h16l-3 9ZM14 13v5M11.5 15.5h5'),
    'fork-knife': phosphor(glyphForkKnife),
    funnel: phosphor(glyphFunnel),
    'game-controller': phosphor(glyphGameController),
    'gear-six': outline('M10 3h4l.8 2.6 2 .9 2.6-.8 2 3.5-2 2v2l2 2-2 3.5-2.6-.8-2 .9L14 21h-4l-.8-2.3-2-.9-2.6.8-2-3.5 2-2v-2l-2-2 2-3.5 2.6.8 2-.9ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'),
    'github-logo': phosphor(glyphGithubLogo),
    globe: outline('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3q8 9 0 18-8-9 0-18Z'),
    'google-chrome-logo': phosphor(glyphGoogleChromeLogo),
    'google-drive-logo': phosphor(glyphGoogleDriveLogo),
    'hard-drive': outline('M3 13l2-8h14l2 8v6H3ZM3 13h18M7 16h.1M11 16h.1'),
    'hard-drives': outline('M4 3h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM4 14h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1ZM6 6.5h1M6 17.5h1'),
    house: outline('M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10'),
    'identification-card': outline('M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM10 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM5 16q3-5 6 0M14 10h5M14 14h4'),
    image: phosphor(glyphImage),
    info: phosphor(glyphInfo),
    key: outline('M10 14a5.8 5.8 0 1 1 3.2 3.2L9.5 21H5v-4h2v-2h2l1-1ZM16 8h.01'),
    keyboard: phosphor(glyphKeyboard),
    laptop: outline('M4 16V6q0-2 2-2h12q2 0 2 2v10M2 17h20l-2 3H4z'),
    lightning: phosphor(glyphLightning),
    link: phosphor(glyphLink),
    'linux-logo': phosphor(glyphLinuxLogo),
    list: phosphor(glyphList),
    'list-bullets': outline('M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1'),
    'lock-simple': outline('M5 10h14q1 0 1 2v7q0 2-1 2H5q-1 0-1-2v-7q0-2 1-2ZM7 10V7a5 5 0 0 1 10 0v3M12 14v3'),
    'lock-simple-open': phosphor(glyphLockSimpleOpen),
    'magic-wand': phosphor(glyphMagicWand),
    'magnifying-glass': outline('M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6'),
    'map-pin': phosphor(glyphMapPin),
    // End the five links at the node outlines to keep their centers transparent.
    mesh: outline('M7 4a2 2 0 1 0 4 0a2 2 0 1 0-4 0ZM18 8a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z' +
        'M13 20a2 2 0 1 0 4 0a2 2 0 1 0-4 0ZM2 14a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z' +
        'M10.88 4.68 18.12 7.32M19.23 9.85 15.77 18.15M13.24 19.04 5.76 14.96M4.89 12.21 8.11 5.79M5.87 13.3 18.13 8.7'),
    minus: phosphor(glyphMinus),
    'minus-circle': phosphor(glyphMinusCircle),
    moon: phosphor(glyphMoon),
    newspaper: phosphor(glyphNewspaper),
    'note-pencil': outline('M14 6l4 4M4 20l1-5L17 3q1-1 2 0l2 2q1 1 0 2L9 19ZM14 20h7'),
    'paint-brush': phosphor(glyphPaintBrush),
    'paper-plane-tilt': phosphor(glyphPaperPlaneTilt),
    paperclip: phosphor(glyphPaperclip),
    'pencil-simple': phosphor(glyphPencilSimple),
    play: phosphor(glyphPlay),
    plug: phosphor(glyphPlug),
    plus: outline('M12 5v14M5 12h14'),
    printer: phosphor(glyphPrinter),
    prohibit: phosphor(glyphProhibit),
    'push-pin': phosphor(glyphPushPin),
    'puzzle-piece': outline('M6 6h3V4a2.5 2.5 0 0 1 5 0v2h5q2 0 2 2v3h-2a2.5 2.5 0 0 0 0 5h2v3q0 2-2 2H6q-2 0-2-2v-3H3a2.5 2.5 0 0 1 0-5h1V8q0-2 2-2Z'),
    'qr-code': phosphor(glyphQrCode),
    question: phosphor(glyphQuestion),
    record: phosphor(glyphRecord),
    'seal-check': phosphor(glyphSealCheck),
    'shield-check': outline('M12 3l8 3v5q0 6-8 10-8-4-8-10V6ZM8.5 12l2.5 2.5 4.5-5'),
    'sidebar-simple': outline('M4 4h16q1 0 1 2v12q0 2-1 2H4q-1 0-1-2V6q0-2 1-2ZM9 4v16'),
    'sign-out': outline('M10 4H5q-2 0-2 2v12q0 2 2 2h5M9 12h12M16 7l5 5-5 5'),
    signature: phosphor(glyphSignature),
    'sort-ascending': phosphor(glyphSortAscending),
    'sort-descending': phosphor(glyphSortDescending),
    spinner: phosphor(glyphSpinner),
    square: phosphor(glyphSquare),
    'squares-four': outline('M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z'),
    star: outline('M12 3l3 6 6.5 1-4.7 4.6 1.1 6.4L12 18l-5.9 3 1.1-6.4L2.5 10 9 9Z'),
    sun: phosphor(glyphSun),
    tag: phosphor(glyphTag),
    target: phosphor(glyphTarget),
    'terminal-window': outline('M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM6 9l3 3-3 3m6 0h5'),
    translate: phosphor(glyphTranslate),
    trash: outline('M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'),
    tray: phosphor(glyphTray),
    'tree-structure': phosphor(glyphTreeStructure),
    'twitter-logo': phosphor(glyphTwitterLogo),
    usb: phosphor(glyphUsb),
    user: outline('M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21v-2q0-5 8-5t8 5v2'),
    users: phosphor(glyphUsers),
    warning: outline('M11 4q1-2 2 0l9 15q1 2-2 2H4q-3 0-2-2ZM12 9v5M12 17v.1'),
    'warning-circle': phosphor(glyphWarningCircle),
    'wifi-high': outline('M2 8a16 16 0 0 1 20 0M5.5 12a10.5 10.5 0 0 1 13 0M9 16a5 5 0 0 1 6 0M12 20v-.1'),
    'windows-logo': phosphor(glyphWindowsLogo),
    wrench: phosphor(glyphWrench),
    x: outline('M6 6l12 12M18 6 6 18'),
    'x-circle': phosphor(glyphXCircle)
} satisfies Record<GlyphName, ReturnType<typeof outline> | ReturnType<typeof phosphor>>;
