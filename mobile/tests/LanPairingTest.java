package com.galact.pictureocr.mobile;

public class LanPairingTest {
    public static void main(String[] args) {
        String token = "a".repeat(43);
        for (String host : new String[]{"10.0.1.2", "192.168.1.2", "172.16.0.1", "172.31.0.1"}) {
            String address = host + ":3210/#/lan/" + token;
            if (!("http://" + address).equals(LanPairing.parse("pictureocr://" + address.replace("/#/", "/")))) throw new AssertionError(host);
        }
        for (String host : new String[]{"localhost", "127.0.0.1", "172.32.0.1", "10.0.0.256", "010.0.0.1", "192.168.1.1@example.com", "10.1.2.3:80/path", "169.254.1.2"}) {
            if (LanPairing.parse("pictureocr://" + host + ":3210/lan/" + token) != null) throw new AssertionError(host);
        }
        for (String suffix : new String[]{"0/lan/" + token, "65536/lan/" + token, "80/lan/x", "80/lan/" + token + "?a", "80/mobile-app.html"}) {
            if (LanPairing.parse("pictureocr://10.1.2.3:" + suffix) != null) throw new AssertionError(suffix);
        }
    }
}
