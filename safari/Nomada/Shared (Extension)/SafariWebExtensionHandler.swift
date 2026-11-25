import SafariServices
import NomadaCore
import os.log

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private let controller = TunnelController()

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let rawMessage: Any?
        if #available(iOS 15.0, macOS 11.0, *) {
            rawMessage = request?.userInfo?[SFExtensionMessageKey]
        } else {
            rawMessage = request?.userInfo?["message"]
        }

        guard let message = rawMessage as? [String: Any],
              let action = message["action"] as? String else {
            reply(context: context, payload: NativeResponse(success: false, error: "Invalid native message").toDictionary())
            return
        }

        Task {
            let payload = await handle(action: action, message: message)
            reply(context: context, payload: payload)
        }
    }

    private func handle(action: String, message: [String: Any]) async -> [String: Any] {
        switch action {
        case "applyProxy":
            let blockAll = message["blockAll"] as? Bool ?? false
            let profile: ProxyProfilePayload?
            if let profileDict = message["profile"],
               let data = try? JSONSerialization.data(withJSONObject: profileDict) {
                profile = try? JSONDecoder().decode(ProxyProfilePayload.self, from: data)
            } else {
                profile = nil
            }
            return await controller.apply(profile: profile, blockAll: blockAll).toDictionary()

        case "disableProxy":
            return await controller.disable().toDictionary()

        case "detectProxy":
            guard let targetDict = message["target"],
                  let data = try? JSONSerialization.data(withJSONObject: targetDict),
                  let target = try? JSONDecoder().decode(ProbeTargetPayload.self, from: data) else {
                return ProbeResponse(success: false, error: "Invalid probe target").toDictionary()
            }
            return await ProxyProbe.detect(target: target).toDictionary()

        case "getStatus":
            return await controller.status().toDictionary()

        default:
            return NativeResponse(success: false, error: "Unknown action: \(action)").toDictionary()
        }
    }

    private func reply(context: NSExtensionContext, payload: [String: Any]) {
        let response = NSExtensionItem()
        if #available(iOS 15.0, macOS 11.0, *) {
            response.userInfo = [SFExtensionMessageKey: payload]
        } else {
            response.userInfo = ["message": payload]
        }
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
