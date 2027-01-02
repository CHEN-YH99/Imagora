import { PaymentAvailability } from "../components/PaymentAvailability";
import type { Metadata, Viewport } from "next";
import { ImageChannelLifecycle } from "../components/ImageChannelLifecycle";
import { GenerationReminderCenter } from "../components/GenerationReminderCenter";
import { SiteAnnouncementModal } from "../components/SiteAnnouncementModal";
import "./globals.css";

export const metadata: Metadata = {
  title: "Imagora - 智能图片生成平台",
  description: "面向创作者、电商运营和内容团队的积分制智能图片生成平台。"
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#07070A"
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" data-scroll-behavior="smooth">
      <body>
        <ImageChannelLifecycle />
        <GenerationReminderCenter />
        <SiteAnnouncementModal />
        <PaymentAvailability>{children}</PaymentAvailability>
      </body>
    </html>
  );
}
