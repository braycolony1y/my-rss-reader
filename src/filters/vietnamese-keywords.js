// Multi-syllable units used to segment headlines. Common reporting language
// still occupies a word boundary, even when it should never become a filter.
const units = text => text.trim().split(/\s*\|\s*/);

export const VI_TOPIC_UNITS = units(`
bộ chính trị | ban bí thư | bộ tài chính | bộ tư pháp | bộ công an | bộ quốc phòng |
bộ nội vụ | bộ ngoại giao | bộ y tế | bộ xây dựng | bộ công thương | bộ văn hóa |
quốc hội | hội đồng nhân dân | ủy ban nhân dân |
khu kinh tế đặc biệt | khu kinh tế | khu chế xuất | khu công nghiệp | đặc khu kinh tế |
tàu cao tốc | đường sắt cao tốc | đường vành đai | xe buýt | xe buýt điện |
nhà máy xe điện | xe điện | pin thể rắn | trạm sạc | xe tự lái |
trí tuệ nhân tạo | mô hình ngôn ngữ lớn | trung tâm dữ liệu | chip nhớ | chip bán dẫn |
bán dẫn | linh kiện | điện toán đám mây | mã nguồn mở | mã hóa internet |
lỗ hổng bảo mật | lỗ hổng | tấn công mạng | mã độc | dữ liệu cá nhân |
điện thoại gập | đồng hồ thông minh | kính sapphire | màn hình oled |
robot hình người | vệ tinh | tên lửa | tàu vũ trụ | không gian mạng |
chứng khoán | cổ phiếu | cổ tức | trái phiếu | lãi suất | tỷ giá |
thanh khoản | vốn hóa | vốn đầu tư công | khối ngoại | mua ròng | bán ròng |
chứng khoán phái sinh | ngân hàng trung ương | giá vàng | vàng miếng | vàng nhẫn |
doanh nghiệp niêm yết | nợ xấu | quyền sở hữu | bảo hiểm xã hội |
khí gas | khí đốt | bình gas | vụ nổ | hỏa hoạn | phòng cháy chữa cháy |
lừa đảo trực tuyến | lừa đảo qua mạng | chiếm đoạt tài sản | an toàn giao thông |
không khí lạnh | mưa đá | sạt lở | sóng thần | động đất | biến đổi khí hậu |
năng lượng tái tạo | điện hạt nhân | vũ khí hạt nhân | phòng không |
thú cưng | phúc lợi động vật | thực phẩm chức năng | an toàn thực phẩm | rò rỉ khí gas |
tuyển dụng công chức | tuyển dụng | công chức | viên chức | cán bộ công chức |
khoa học công nghệ | khoa học và công nghệ | quần vợt | cử tạ | biển tên đường | sụt lún
`);

export const VI_NAME_UNITS = units(`
hà nội | hải phòng | đà nẵng | hồ chí minh | tp.hcm | tp hcm | tphcm | cần thơ | đồng nai | quảng ninh |
việt nam | trung quốc | hàn quốc | nhật bản | đông nam á | cộng hòa séc |
việt nam-cộng hòa séc | văn miếu-quốc tử giám | vạn lý trường thành |
belarus | ukraine | singapore | israel | indonesia | malaysia | philippines
`);

export const VI_GENERIC_UNITS = units(`
đồng ý | chủ trương | thành lập | khởi tố | bắt giữ | truy tố | điều tra |
điều tra làm rõ | công bố | cho biết | cho hay | dự kiến | liên quan | liên quan đến |
thông tin | thông báo | thông qua | giới thiệu | đề xuất | đề nghị | yêu cầu | tiếp tục | bắt đầu |
kết thúc | tạm dừng | triển khai | chuẩn bị | ra mắt | chốt lịch | khởi công |
tham dự | diễn ra | đạt được | phát hiện | hé lộ | xuất hiện | xuất xưởng |
diễn biến | diễn biến mới | nhu cầu | số lượng | giá cao | giảm nhẹ | tăng mạnh |
tăng trưởng | động lực | hợp tác | hợp tác kinh tế | đóng gói | sản xuất | hàng loạt |
đầu tiên | thế giới | chính thức | áp dụng | cơ chế | chính sách | đặc thù | đặc biệt |
tổng thống | thủ tướng | phó thủ tướng | tổng bí thư | chủ tịch nước | chủ tịch |
giám đốc | phó giám đốc | tổng giám đốc | tỷ phú | tỉ phú | thành phố | công an |
chính quyền | chính phủ | chính trị | kinh tế | công ty | công ty cổ phần | tập đoàn |
bộ giáo dục và đào tạo | bộ khoa học và công nghệ |
công ty trách nhiệm hữu hạn | cán bộ | nhân viên | người dân | gia đình | cô gái |
doanh nghiệp | công nghiệp | diễn đàn doanh nghiệp | đại sứ quán | bình chọn |
giải thưởng | cửa hàng | câu chuyện | lý do | lý giải | bất ngờ |
thử nghiệm | thử thách | chuyên nghiệp | quan trọng | nghiêm trọng | ảnh hưởng |
tranh cãi | sự kiện | hậu quả | chuyển biến | mạnh mẽ | tình hình | thời gian |
tình trạng | kết quả | báo cáo | phát biểu | chia sẻ | thông tin mới | cập nhật |
thiệt hại | tử vong | thi thể | nạn nhân | bị can | vụ án | nguồn gốc | nguồn cung cấp |
nguồn cung | cung cấp | khám nghiệm | hiện trường | xác định | nguyên nhân |
lừa đảo | kỳ nghỉ | kỳ nghỉ dưỡng |
tuyên bố chung | đe dọa | chăm sóc | sân bay | cảng hàng không quốc tế | tin nhanh chứng khoán |
tỷ đồng | tỉ đồng | triệu đồng | nghìn đồng | ngàn đồng | triệu usd |
tiêu đề | bài viết | nội dung | tin tức | mới nhất | chi tiết | theo dõi |
cả nước | trên cả nước | hôm nay | năm nay | năm ngoái | tháng này | tuần này |
bình luận | quảng cáo | xem thêm | đọc thêm | hình ảnh | bức ảnh | bài học |
tuyển sinh | điều chuyển | thay đổi | hoạt động | công việc | làm việc
`);
