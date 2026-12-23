import Cocoa
import ApplicationServices
typealias UI = AXUIElement
func attr(_ x:UI, _ k:String) -> CFTypeRef? {
    var out:CFTypeRef?
    return AXUIElementCopyAttributeValue(x,k as CFString,&out) == .success ? out : nil
}
func str(_ x:UI,_ k:String) -> String { attr(x,k) as? String ?? "" }
func role(_ x:UI)->String { str(x,"AXRole") }
func kids(_ x:UI)->[UI] { attr(x,"AXChildren") as? [UI] ?? [] }
func desc(_ x:UI)->String {str(x,"AXDescription")}
func val(_ x:UI)->String {str(x,"AXValue")}
func title(_ x:UI)->String {str(x,"AXTitle")}
func windows(_ app:UI)->[UI] {attr(app,"AXWindows") as? [UI] ?? []}
func gemini()->UI? {
    guard let p=NSRunningApplication.runningApplications(withBundleIdentifier:"com.google.GeminiMacOS").first else{return nil}
    let a=AXUIElementCreateApplication(p.processIdentifier)
    AXUIElementSetMessagingTimeout(a,2)
    return a
}
func set(_ x:UI,_ k:String,_ v:CFTypeRef)->Bool{AXUIElementSetAttributeValue(x,k as CFString,v) == .success}
func press(_ x:UI)->Bool{AXUIElementPerformAction(x,"AXPress" as CFString) == .success}
func nodes(_ e:UI,depth:Int=0,limit:Int=40,budget:inout Int,fn:(UI,Int)->Void){
    if depth>limit || budget<1{return}
    budget-=1;fn(e,depth)
    for x in kids(e){nodes(x,depth:depth+1,limit:limit,budget:&budget,fn:fn)}
}
func all(_ w:UI)->[UI]{var n=2400,res=[UI]();nodes(w,budget:&n){ x,_ in res.append(x)};return res}
