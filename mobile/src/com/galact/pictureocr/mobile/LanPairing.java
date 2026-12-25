package com.galact.pictureocr.mobile;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class LanPairing {
    private static final Pattern LINK = Pattern.compile("pictureocr://((?:10|172|192)(?:\\.(?:0|[1-9][0-9]{0,2})){3}):([1-9][0-9]{0,4})/lan/([A-Za-z0-9_-]{43})");

    static String parse(String link) {
        if (link == null) return null;
        Matcher match = LINK.matcher(link);
        if (!match.matches() || Integer.parseInt(match.group(2)) > 65535) return null;
        String[] parts = match.group(1).split("\\.");
        for (String part : parts) if (Integer.parseInt(part) > 255) return null;
        int second = Integer.parseInt(parts[1]);
        if (parts[0].equals("172") && (second < 16 || second > 31)) return null;
        if (parts[0].equals("192") && second != 168) return null;
        return "http://" + match.group(1) + ":" + match.group(2) + "/#/lan/" + match.group(3);
    }
}
